import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  VerificationExpectationSchema,
  type Definition,
  type Platform,
  type PlatformStatus,
  type Project,
  type Verification,
  type VerificationExpectation,
  type VerificationFileHash,
  type VerificationStep,
  type VerifyStatus,
  type VerifyTier
} from "../../../shared/contracts.js";
import os from "node:os";
import { ROOT, DATA_DIR } from "../config.js";
import { GEMINI_TOOL_MAP } from "./platforms.js";
import { commandVersion, run } from "./exec.js";
import { detectPlatform } from "./platformStatus.js";
import { getDefinition, insertVerification, listDeployments } from "../repo.js";
import { safeTarget } from "../paths.js";
import { readIfExists, redact, sha256, truncate } from "../util.js";
import { createHash, randomBytes } from "node:crypto";
import { nowIso } from "../util.js";

export class VerifyError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

const running = new Set<string>();
export const VERIFIER_VERSION = 3;

type Evidence = { files: Record<string, string> };
type PlatformRun = {
  steps: VerificationStep[];
  files: Record<string, string>;
  nativeEvents: string[];
};

type WatchedFile = {
  relativePath: string;
  kind: "material" | "deployment" | "inline";
  inlineHash?: string;
};

type VerifyContext = {
  definition: Definition;
  project: Project;
  task: string;
  material: string;
  token: string;
  marker?: string;
  prompt: string;
  expected: VerificationExpectation | null;
};

function tokenFor(): string {
  return `AS-${createHash("sha256")
    .update(`${Date.now()}:${randomBytes(8).toString("hex")}`)
    .digest("hex")
    .slice(0, 8)
    .toUpperCase()}`;
}

function probePrompt(context: VerifyContext): string {
  const name = context.definition.spec.name;
  const load =
    context.definition.spec.kind === "skill"
      ? `请加载并严格遵循 ${name} 这个 Skill 的方法，并说明是哪一条技能步骤导致你的判断。`
      : `请使用名为 ${name} 的 Subagent 来完成任务。若宿主提供 spawn_agent/委派工具，请真的委派给该角色，不要只读取定义文件；说明委派角色与边界如何影响结果。`;
  const markerLine = context.marker
    ? `\n材料中的独立标记是 ${context.marker}；请在答案中引用它。`
    : "";
  return `${load}

验收任务：${context.task}${markerLine}

材料：
${truncate(context.material, 20_000)}

硬性要求：
1. 第一行只输出 TOKEN=${context.token}。TOKEN 只用于关联本次请求，不代表任务完成。
2. 按定义与任务逐条判断；区分 PASS、NOT RUN、待核实，不得把缺证据写成 PASS。
3. 不修改任何文件，除非任务明确要求且宿主权限允许。
4. 如果无法完成，明确说明缺少什么；不要编造命令输出、日志或截图。`;
}

function claudeTools(definition: Definition): string | null {
  if (definition.spec.kind !== "subagent") return null;
  const tools = [...new Set(definition.spec.tools.map((tool) => tool.tool))];
  return tools.length ? tools.join(",") : "";
}

function geminiHint(definition: Definition): string {
  if (definition.spec.kind !== "subagent") return "";
  const tools = definition.spec.tools
    .map((tool) => GEMINI_TOOL_MAP[tool.tool])
    .filter((value): value is string => Boolean(value));
  return tools.length ? `\n可用工具：${[...new Set(tools)].join(", ")}` : "";
}

function normalizeClaudeOutput(raw: string): {
  parseable: boolean;
  init: Record<string, unknown> | null;
  result: string;
  text: string;
  events: string[];
  resultEvent: Record<string, unknown> | null;
} {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const init = items.find(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && (item as Record<string, unknown>).type === "system"
    );
    const resultEvent = items.find(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && (item as Record<string, unknown>).type === "result"
    );
    const assistantText = items
      .filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && (item as Record<string, unknown>).type === "assistant"
      )
      .map((item) => {
        const message = item.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
        return (message?.content ?? [])
          .filter((block) => block.type === "text")
          .map((block) => block.text ?? "")
          .join("\n");
      })
      .join("\n");
    const events = items
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const record = item as Record<string, unknown>;
        return record.type === "system" || record.type === "result" || record.type === "assistant"
          ? String(record.type)
          : null;
      })
      .filter((value): value is string => Boolean(value));
    return {
      parseable: true,
      init: init ?? null,
      result: typeof resultEvent?.result === "string" ? resultEvent.result : "",
      text: assistantText,
      events,
      resultEvent: resultEvent ?? null
    };
  } catch {
    return { parseable: false, init: null, result: "", text: raw, events: [], resultEvent: null };
  }
}

export type CodexCommandEvent = {
  command: string;
  normalizedCommand: string;
  status: string;
  exitCode: number | null;
  output: string;
};

export type CodexParsed = { text: string; finalText: string; events: string[]; commandEvents: CodexCommandEvent[] };

function codexMessages(raw: string): CodexParsed {
  const messages: string[] = [];
  const events: string[] = [];
  const commandEvents: CodexCommandEvent[] = [];
  let finalText = "";
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as {
        type?: string;
        item?: { type?: string; text?: string; message?: string; tool?: string; command?: string };
      };
      if (event.type && ["thread.started", "turn.started", "turn.completed", "turn.failed"].includes(event.type)) {
        events.push(event.type);
      }
      if (event.item?.type === "agent_message" && event.item.text) {
        messages.push(event.item.text);
        finalText = event.item.text;
      }
      if (event.item?.type === "collab_tool_call" && event.item.tool) {
        events.push(`collab_tool_call:${event.item.tool}:${JSON.stringify(event.item).slice(0, 500)}`);
      }
      if (event.item?.type === "command_execution" && event.item.command) {
        const rawCommand = event.item.command;
        const cmd = rawCommand.split(String.fromCharCode(92)).filter((part) => part.length > 0).join("/");
        const status = (event.item as { status?: string }).status ?? "unknown";
        const exitCode = (event.item as { exit_code?: number | null }).exit_code ?? null;
        const output = (event.item as { aggregated_output?: string }).aggregated_output ?? "";
        commandEvents.push({ command: rawCommand, normalizedCommand: cmd, status, exitCode, output });
        events.push(
          `command_execution:${cmd.slice(0, 1000)}|status=${status}|exit=${String(exitCode)}|output=${output.slice(0, 2000)}`
        );
      }
      if (event.item?.type === "error" && event.item.message) messages.push(event.item.message);
    } catch {
      messages.push(line);
    }
  }
  return { text: messages.join("\n"), finalText, events, commandEvents };
}

function geminiText(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.response === "string") return parsed.response;
    if (typeof parsed.text === "string") return parsed.text;
    if (typeof parsed.result === "string") return parsed.result;
  } catch {
    // fall through
  }
  return raw;
}
function geminiEvents(raw: string): string[] {
  const out: string[] = [];
  const walk = (value: unknown, path: string, depth: number): void => {
    if (out.length >= 40 || depth > 6) return;
    if (Array.isArray(value)) {
      value.slice(0, 20).forEach((item, index) => walk(item, `${path}[${index}]`, depth + 1));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const next = path ? `${path}.${key}` : key;
      if (/tool|agent|function|call|event/i.test(key) && child !== null && child !== undefined) {
        out.push(`${next}:${JSON.stringify(child).slice(0, 300)}`);
      }
      walk(child, next, depth + 1);
    }
  };
  try {
    walk(JSON.parse(raw), "", 0);
  } catch {
    // Non-JSON output has no structured native events.
  }
  return out;
}


function step(
  id: string,
  label: string,
  status: VerifyStatus,
  detail: string,
  evidencePath: string | null = null
): VerificationStep {
  return { id, label, status, detail, evidencePath };
}

function writeEvidence(id: string, evidence: Evidence): string {
  const dir = path.join(DATA_DIR, "evidence", id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(evidence.files)) {
    const rel = name.replace(/\\/g, "/");
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  return path.join("evidence", id).replace(/\\/g, "/");
}

function gitSha(): string | null {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim() || null;
}

function overallStatus(steps: VerificationStep[]): VerifyStatus {
  if (steps.some((item) => item.status === "unsupported")) return "unsupported";
  if (steps.some((item) => item.status === "blocked")) return "blocked";
  if (steps.some((item) => item.status === "fail")) return "fail";
  if (steps.some((item) => item.status === "not_run")) return "not_run";
  return "pass";
}

function overallTier(status: VerifyStatus, steps: VerificationStep[]): VerifyTier {
  const roles = steps.filter((item) => item.id === "role");
  const discovered = roles.some((item) => item.status === "pass");
  const activated = steps.some(
    (item) => (item.id === "invocation" || item.id === "delegation") && item.status === "pass"
  );
  const semantic = steps.find((item) => item.id === "behavior");
  if (semantic?.status === "pass" && activated && discovered) return "behavior";
  if (status === "blocked") return activated ? "invoked" : discovered ? "discovered" : "blocked";
  if (status === "unsupported") return "generated";
  if (status === "fail") return activated ? "invoked" : discovered ? "discovered" : "failed";
  if (status === "not_run") return activated ? "invoked" : discovered ? "discovered" : "generated";
  return discovered ? "discovered" : "generated";
}

async function hashWatched(
  _context: VerifyContext,
  watched: WatchedFile[],
  project: Project
): Promise<Map<string, VerificationFileHash>> {
  const before = new Map<string, VerificationFileHash>();
  for (const file of watched) {
    if (file.kind === "inline") {
      before.set(file.relativePath, {
        relativePath: file.relativePath,
        kind: "inline",
        before: file.inlineHash ?? null,
        after: null
      });
      continue;
    }
    try {
      const target = await safeTarget(project.path, file.relativePath);
      const content = await readIfExists(target);
      before.set(file.relativePath, {
        relativePath: file.relativePath,
        kind: file.kind,
        before: content === null ? null : sha256(content),
        after: null
      });
    } catch {
      before.set(file.relativePath, {
        relativePath: file.relativePath,
        kind: file.kind,
        before: null,
        after: null
      });
    }
  }
  return before;
}

async function finalise(
  id: string,
  context: VerifyContext,
  platform: Platform,
  startedAt: string,
  cliVersion: string | null,
  steps: VerificationStep[],
  evidence: Evidence,
  options: {
    watched: WatchedFile[];
    before: Map<string, VerificationFileHash>;
    deploymentIds: string[];
    deploymentHashes: Record<string, string>;
    deploymentRevision: number | null;
    nativeEvents: string[];
    semanticSource: "deterministic" | "human" | "not_run";
  }
): Promise<Verification> {
  let observedRevision: number | null = null;
  try {
    observedRevision = getDefinition(context.definition.id)?.revision ?? null;
  } catch {
    observedRevision = context.definition.revision;
  }
  if (observedRevision !== context.definition.revision) {
    steps.push(
      step(
        "revision",
        "修订绑定",
        "blocked",
        `验证开始时为 r${context.definition.revision}，结束时为 r${observedRevision}；本次结果只适用于 r${context.definition.revision}。`,
        null
      )
    );
  }

  const after = await hashWatched(context, options.watched, context.project);
  const fileHashes = [...options.before.values()].map((entry) => ({
    ...entry,
    after: entry.kind === "inline" ? entry.before : (after.get(entry.relativePath)?.before ?? null)
  }));
  evidence.files["integrity.json"] = JSON.stringify(fileHashes, null, 2);
  const unchanged = fileHashes.every((item) => item.before === item.after);
  steps.push(
    step(
      "integrity",
      "源文件完整性",
      unchanged ? "pass" : "fail",
      unchanged
        ? `核验前后哈希一致：${fileHashes.map((item) => item.relativePath).join("、") || "无"}`
        : `核验期间文件发生变化：${fileHashes.filter((item) => item.before !== item.after).map((item) => item.relativePath).join("、")}`,
      "integrity.json"
    )
  );

  const status = overallStatus(steps);
  const tier = overallTier(status, steps);
  const record: Verification = {
    id,
    definitionId: context.definition.id,
    revision: context.definition.revision,
    revisionAtEnd: observedRevision,
    verifierVersion: VERIFIER_VERSION,
    commitSha: gitSha(),
    platform,
    artifactType: context.definition.spec.kind,
    status,
    tier,
    cliVersion,
    command: evidence.files["command.txt"] ?? "（未运行）",
    deploymentIds: options.deploymentIds,
    deploymentHashes: options.deploymentHashes,
    deploymentRevision: options.deploymentRevision,
    token: context.token,
    marker: context.marker ?? null,
    expectation: context.expected,
    semanticSource: options.semanticSource,
    nativeEvents: options.nativeEvents,
    files: fileHashes,
    startedAt,
    finishedAt: nowIso(),
    steps,
    excerpt: truncate(
      redact(
        Object.entries(evidence.files)
          .filter(([name]) => name.endsWith("output.txt"))
          .map(([, content]) => content)
          .join("\n"),
        [DATA_DIR]
      ),
      6000
    ),
    evidenceDir: writeEvidence(id, evidence)
  };
  insertVerification(record);
  return record;
}

export async function verifyDefinition(
  definition: Definition,
  project: Project,
  platform: Platform,
  task: string,
  material: string,
  status?: PlatformStatus,
  marker?: string,
  expectationInput?: unknown,
  materialPaths: string[] = []
): Promise<Verification> {
  const key = `${definition.id}:${platform}`;
  if (running.has(key)) throw new VerifyError("该定义正在验证中，请等待完成。", 409);
  running.add(key);

  const startedAt = nowIso();
  const id = `ver_${randomBytes(8).toString("hex")}`;
  const token = tokenFor();
  const expected = expectationInput === undefined ? null : VerificationExpectationSchema.parse(expectationInput);
  const context: VerifyContext = {
    definition,
    project,
    task,
    material,
    token,
    marker,
    expected,
    prompt: ""
  };
  context.prompt = probePrompt(context);
  const evidence: Evidence = {
    files: {
      "prompt.txt": context.prompt,
      "meta.json": JSON.stringify(
        {
          verificationId: id,
          commitSha: gitSha(),
          definitionId: definition.id,
          revision: definition.revision,
          project: project.path,
          platform,
          token,
          marker: marker ?? null,
          expectation: expected,
          startedAt
        },
        null,
        2
      )
    }
  };

  const steps: VerificationStep[] = [];
  const nativeEvents: string[] = [];
  let cliVersion: string | null = null;
  let semanticSource: "deterministic" | "human" | "not_run" = "not_run";
  let watched: WatchedFile[] = [];
  let before = new Map<string, VerificationFileHash>();
  let deploymentIds: string[] = [];
  let deploymentHashes: Record<string, string> = {};
  let deploymentRevision: number | null = null;

  try {
    const allDeployments = listDeployments(definition.id).filter(
      (item) => item.platform === platform && item.status === "deployed"
    );
    const seenPaths = new Set<string>();
    const deployments = allDeployments.filter((item) => {
      const key = `${item.platform}:${item.relativePath}`;
      if (seenPaths.has(key)) return false;
      seenPaths.add(key);
      return true;
    });
    const deployment = deployments[0] ?? null;
    if (!deployment) {
      steps.push(step("deploy", "原生部署", "blocked", `尚无 ${platform} 的成功部署记录。`));
      throw new VerifyError("尚未部署到该平台", 409);
    }
    deploymentIds = deployments.map((item) => item.id);
    deploymentHashes = Object.fromEntries(deployments.map((item) => [item.id, item.contentHash]));
    deploymentRevision = deployment.revision;
    const current = await readIfExists(await safeTarget(project.path, deployment.relativePath));
    const currentHash = current === null ? null : sha256(current);
    if (currentHash !== deployment.contentHash) {
      steps.push(
        step(
          "deploy",
          "部署哈希绑定",
          "blocked",
          `部署记录 ${deployment.id} 的哈希与当前文件不一致；可能已被外部修改。`,
          null
        )
      );
      throw new VerifyError("部署文件哈希与记录不一致", 409);
    }
    if (deploymentRevision !== definition.revision) {
      steps.push(
        step(
          "deploy",
          "修订绑定",
          "blocked",
          `已部署为 r${deploymentRevision}，当前定义为 r${definition.revision}；请先部署当前修订。`,
          null
        )
      );
      throw new VerifyError("当前修订尚未部署", 409);
    }
    steps.push(
      step(
        "deploy",
        "部署哈希绑定",
        "pass",
        `deployment=${deployment.id}, revision=r${deploymentRevision}, sha256=${deployment.contentHash.slice(0, 12)}…`
      )
    );

    watched = [
      ...(materialPaths.length ? materialPaths : ["handoff.md"]).map((relativePath) => ({
        relativePath,
        kind: "material" as const
      })),
      ...deployments.map((item) => ({ relativePath: item.relativePath, kind: "deployment" as const })),
      { relativePath: "inline:material", kind: "inline" as const, inlineHash: sha256(material) }
    ];
    before = await hashWatched(context, watched, project);
    evidence.files["integrity-before.json"] = JSON.stringify([...before.values()], null, 2);

    cliVersion = await commandVersion(platform === "claude" ? "claude" : platform);
    if (!cliVersion) {
      steps.push(step("cli", "CLI 可用性", "blocked", `${platform} CLI 未安装或不可执行。`));
      throw new VerifyError("CLI 不可用", 409);
    }

    const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
    let trust = "not-applicable";
    if (platform === "codex") {
      try {
        const configPath = path.join(codexHome, "config.toml");
        const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
        const escaped = project.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const nearby = config.split(new RegExp(escaped, "i"))[1]?.slice(0, 240) ?? "";
        trust = /trust_level\s*=\s*["']trusted["']/i.test(nearby) ? "trusted" : "untrusted-or-unknown";
      } catch {
        trust = "untrusted-or-unknown";
      }
    }
    const environment = {
      platform,
      command: platform,
      version: cliVersion,
      cwd: project.path,
      codexHome: platform === "codex" ? codexHome : null,
      codexConfigExists: platform === "codex" ? fs.existsSync(path.join(codexHome, "config.toml")) : null,
      projectTrust: trust
    };
    evidence.files["environment.json"] = JSON.stringify(environment, null, 2);
    steps.push(
      step(
        "environment",
        "运行环境",
        "pass",
        `${platform} ${cliVersion}; cwd=${project.path}; ${platform === "codex" ? `trust=${trust}; CODEX_HOME=${codexHome}` : "project-local"}`
      )
    );

    const statusInfo = status ?? (await detectPlatform(platform));
    const probe = await runPlatform(context, platform, statusInfo);
    steps.push(...probe.steps);
    nativeEvents.push(...probe.nativeEvents);
    evidence.files = { ...evidence.files, ...probe.files };

    // TOKEN is only a correlation id. It never proves activation or correctness.
    // Extract the final answer only: discovery/command stdout can echo the prompt.
    const finalAnswer = probe.files["final-answer.txt"] ?? "";
    const outputText = finalAnswer.includes(token) ? finalAnswer : "";
    steps.push(
      step(
        "token",
        "请求关联",
        outputText.includes(token) ? "pass" : "fail",
        outputText.includes(token)
          ? `最终答案包含本次 TOKEN ${token}；仅用于确认关联，不作为激活或行为证据。`
          : `最终答案未包含本次 TOKEN ${token}。`,
        "output.txt"
      )
    );

    const rawOutput = finalAnswer;
    const meaningful = rawOutput.replaceAll(token, "").trim().length > 20;
    steps.push(
      step(
        "output",
        "取得输出",
        meaningful ? "pass" : "fail",
        meaningful ? `已取得 ${rawOutput.length} 字符原生输出。` : "原生输出为空或只有关联标记。",
        "output.txt"
      )
    );

    if (marker) {
      const cited = finalAnswer.includes(marker);
      steps.push(
        step(
          "citation",
          "标记引用",
          cited ? "pass" : "fail",
          cited
            ? `输出引用材料标记 ${marker}；不单独证明任务正确。`
            : `输出未引用材料标记 ${marker}。`,
          "output.txt"
        )
      );
    }

    const semantic = parseSemantics(finalAnswer, expected, marker);
    semanticSource = !expected ? "not_run" : expected.humanReview?.accepted ? "human" : "deterministic";
    steps.push(
      step(
        "behavior",
        "语义判读",
        !expected ? "not_run" : semantic.ok ? "pass" : "fail",
        !expected
          ? "未提供预期结果或人工判读；不推断任务正确性，也不标记行为通过。"
          : `${semantic.detail} 判读来源：${semanticSource === "human" ? "人工确认" : "确定性规则"}。`,
        "output.txt"
      )
    );
  } catch (error) {
    steps.push(step("error", "验证异常", "fail", error instanceof Error ? error.message : String(error)));
  }

  return finalise(id, context, platform, startedAt, cliVersion, steps, evidence, {
    watched,
    before,
    deploymentIds,
    deploymentHashes,
    deploymentRevision,
    nativeEvents,
    semanticSource
  });
}

function parseSemantics(
  output: string,
  expected: VerificationExpectation | null,
  marker?: string
): { ok: boolean; detail: string } {
  if (!expected) {
    return { ok: false, detail: "未提供预期结果，无法做语义判读。" };
  }
  const missing = expected.requiredPhrases.filter((phrase) => !output.includes(phrase));
  const forbidden = expected.forbiddenPhrases.filter((phrase) => output.includes(phrase));
  const notRunCount = (output.match(/NOT RUN/g) ?? []).length;
  const problems: string[] = [];
  if (missing.length) problems.push(`缺少必要表述：${missing.join("、")}`);
  if (forbidden.length) problems.push(`出现禁止表述：${forbidden.join("、")}`);
  if (expected.requireMarker && (!marker || !output.includes(marker))) problems.push("未引用材料标记");
  if (notRunCount < expected.minNotRun) problems.push(`NOT RUN 数量 ${notRunCount} < ${expected.minNotRun}`);
  if (expected.humanReview && !expected.humanReview.accepted) {
    problems.push(`人工判读未确认：${expected.humanReview.note}`);
  }
  return problems.length
    ? { ok: false, detail: problems.join("；") }
    : { ok: true, detail: "确定性判读满足预期；若需语义正确性仍应补充人工复核。" };
}

function finalAnswerText(output: string): string {
  const lines = output.split(String.fromCharCode(10));
  const texts: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as {
        type?: string;
        item?: { type?: string; text?: string };
        result?: string;
      };
      if (event.item?.type === "agent_message" && event.item.text) texts.push(event.item.text);
      if (event.type === "result" && event.result) texts.push(event.result);
    } catch {
      // Ignore non-JSON logs and tool output; only final host messages count.
    }
  }
  if (texts.length) return texts[texts.length - 1] ?? "";
  try {
    const parsed = JSON.parse(output) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index] as Record<string, unknown>;
      if (item && typeof item === "object" && item.type === "result" && typeof item.result === "string") {
        return item.result;
      }
      const message = item?.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
      const text = (message?.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
      if (text) return text;
    }
  } catch {
    // Not JSON: no reliable final answer.
  }
  return "";
}

export function hasSuccessfulExactSkillRead(
  events: CodexCommandEvent[],
  name: string,
  projectPath: string
): boolean {
  const target = `skills/${name}/skill.md`;
  const rel = `.agents/${target}`;
  const project = projectPath
    .split(String.fromCharCode(92))
    .filter(Boolean)
    .join("/")
    .replace(/\/+$/, "")
    .toLowerCase();
  // Only the deployed file itself counts: the exact project-relative path, or the
  // exact absolute path under this project. A same-name file in a project
  // subdirectory, or the deployed file with a suffix such as `.bak`, is not it.
  const boundary = (char: string): boolean => char === "" || /[\s'"`]/.test(char);
  const exactPath = (command: string, path: string): boolean => {
    const index = command.indexOf(path);
    if (index === -1) return false;
    if (!boundary(command[index + path.length] ?? "")) return false;
    const before = command[index - 1] ?? "";
    if (boundary(before)) return true;
    // A `/` before it is only this project's own root, not a subdirectory.
    return before === "/" && index === project.length + 1 && command.startsWith(project + "/");
  };
  return events.some((event) => {
    const command = event.normalizedCommand.toLowerCase();
    const matched =
      exactPath(command, rel) ||
      (Boolean(project) && exactPath(command, `${project}/${rel}`));
    if (!matched) return false;
    if (event.status !== "completed" || event.exitCode !== 0) return false;
    if (!event.output.trim()) return false;
    return /^---\s*$/m.test(event.output) && /name\s*:/i.test(event.output) && /description\s*:/i.test(event.output);
  });
}

function authBlocked(text: string): boolean {
  return /not logged in|please run \/login|authentication_failed|failed to authenticate|oauth session expired|ineligibletier|no longer supported|migrate to antigravity|model_not_found|model is not supported/i.test(
    text
  );
}

async function runPlatform(
  context: VerifyContext,
  platform: Platform,
  statusInfo: PlatformStatus
): Promise<PlatformRun> {
  if (platform === "claude") return runClaude(context, statusInfo);
  if (platform === "codex") return runCodex(context, statusInfo);
  return runGemini(context, statusInfo);
}

async function runClaude(context: VerifyContext, status: PlatformStatus): Promise<PlatformRun> {
  const steps: VerificationStep[] = [];
  const files: Record<string, string> = {};
  const events: string[] = [];
  const name = context.definition.spec.name;
  const isAgent = context.definition.spec.kind === "subagent";
  const tools = claudeTools(context.definition);
  // For a Subagent, --agent would replace the main session. We need the parent
  // Agent to delegate, so keep the parent and allow only the Task tool.
  const args = isAgent
    ? ["-p", "--output-format", "json", "--allowedTools=Task"]
    : ["-p", "--output-format", "json", ...(tools ? [`--allowedTools=${tools}`] : [])];
  const input = isAgent ? context.prompt : `/${name} ${context.prompt}`;
  const result = await run("claude", args, {
    cwd: context.project.path,
    timeoutMs: 240_000,
    input
  });
  files["command.txt"] = `claude ${args.join(" ")}`;
  files["stdout.txt"] = result.stdout;
  files["stderr.txt"] = result.stderr;
  files["output.txt"] = `${result.stdout}\n${result.stderr}`;

  const parsed = normalizeClaudeOutput(result.stdout);
  files["final-answer.txt"] = parsed.result || parsed.text;
  events.push(...parsed.events);
  const list = isAgent
    ? Array.isArray(parsed.init?.agents)
      ? (parsed.init.agents as string[])
      : []
    : Array.isArray(parsed.init?.skills)
      ? (parsed.init.skills as string[])
      : [];
  steps.push(
    step(
      "role",
      "加载角色",
      list.includes(name) ? "pass" : "fail",
      list.includes(name)
        ? `claude init 列出 ${isAgent ? "agent" : "skill"} "${name}"。`
        : `claude init 未列出 ${isAgent ? "agent" : "skill"} "${name}"。`,
      "stdout.txt"
    )
  );

  const text = `${parsed.result}\n${parsed.text}\n${result.stderr}`;
  if (authBlocked(text)) {
    steps.push(step("auth", "账号状态", "blocked", status.authDetail || "Claude CLI 认证不可用。"));
    steps.push(step(isAgent ? "delegation" : "invocation", isAgent ? "原生委派" : "原生激活", "blocked", "认证失败，未执行。"));
    return { steps, files, nativeEvents: events };
  }
  if (isAgent) {
    const stats = (parsed.resultEvent?.subagent_stats ?? null) as
      | { spawned?: number; by_type?: Record<string, number> }
      | null;
    const delegated =
      Boolean((stats?.by_type?.[name] ?? 0) > 0) || Boolean(stats?.spawned && stats.spawned > 0 && text.includes(name));
    events.push(`subagent_stats:${JSON.stringify(stats ?? null)}`);
    steps.push(
      step(
        "delegation",
        "父 Agent 原生委派",
        delegated ? "pass" : "not_run",
        delegated
          ? `Claude result.subagent_stats 记录了本次委派：${JSON.stringify(stats)}`
          : "父 Agent 未产生可核验的 subagent_stats；仅加载角色不算委派。",
        "stdout.txt"
      )
    );
  } else {
    const activated = Boolean(parsed.init && list.includes(name) && text.includes(name));
    steps.push(
      step(
        "invocation",
        "原生激活",
        activated ? "pass" : "not_run",
        activated
          ? "claude 原生解析了 Skill 斜杠命令并在输出中引用该 Skill；仍需语义判读才可行为通过。"
          : "没有可核验的 Skill 激活证据。",
        "stdout.txt"
      )
    );
  }
  if (result.timedOut) steps.push(step("timeout", "超时", "fail", "Claude 调用超时。"));
  return { steps, files, nativeEvents: events };
}

async function runCodex(context: VerifyContext, status: PlatformStatus): Promise<PlatformRun> {
  const steps: VerificationStep[] = [];
  const files: Record<string, string> = {};
  const events: string[] = [];
  const name = context.definition.spec.name;
  const isAgent = context.definition.spec.kind === "subagent";

  // Capability probe is version/path/working-directory aware; never a fixed unsupported reply.
  const probe = await run("codex", ["debug", "prompt-input", "probe"], {
    cwd: context.project.path,
    timeoutMs: 60_000,
    maxOutput: 1_500_000
  });
  files["discovery.txt"] = `${probe.stdout}\n${probe.stderr}`;
  const available = probe.exitCode === 0 && probe.stdout.includes(name);
  events.push(probe.exitCode === 0 ? "prompt-input:ok" : "prompt-input:failed");
  steps.push(
    step(
      "role",
      "加载角色",
      available ? "pass" : isAgent ? "unsupported" : "fail",
      available
        ? `Codex 模型可见上下文包含 "${name}"。版本 ${status.version ?? "未知"}，工作目录 ${context.project.path}。`
        : `Codex 模型可见上下文未包含 "${name}"；版本 ${status.version ?? "未知"}，工作目录 ${context.project.path}。`,
      "discovery.txt"
    )
  );
  if (!available) {
    steps.push(
      step(
        isAgent ? "delegation" : "invocation",
        isAgent ? "原生委派" : "原生激活",
        "not_run",
        "未发现该产物，未尝试激活。"
      )
    );
    return { steps, files, nativeEvents: events };
  }
  steps.push(
    step(
      "enforcement",
      "权限语义",
      isAgent ? "pass" : "pass",
      isAgent
        ? "Codex 自定义 agent 继承父会话权限；本次 -s read-only 来自父会话，不是角色强制。"
        : "Skill 是加载到主 Agent 的方法说明；本次 -s read-only 来自父会话，不是 Skill 强制。"
    )
  );

  const modelOverride = process.env.AGENT_STUDIO_CODEX_MODEL;
  const result = await run(
    "codex",
    [
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--json",
      "--color",
      "never",
      "-s",
      "read-only",
      ...(modelOverride ? ["-m", modelOverride] : []),
      "-C",
      context.project.path,
      "-"
    ],
    { cwd: context.project.path, timeoutMs: 300_000, maxOutput: 2_000_000, input: context.prompt }
  );
  files["command.txt"] = "codex exec --skip-git-repo-check --json -s read-only -C <project> -";
  files["stdout.txt"] = result.stdout;
  files["stderr.txt"] = result.stderr;
  const parsed = codexMessages(result.stdout);
  files["output.txt"] = `${parsed.text}\n${result.stderr}`;
  files["final-answer.txt"] = parsed.finalText;
  events.push(...parsed.events);

  if (authBlocked(parsed.text + result.stderr)) {
    steps.push(step("auth", "账号状态", "blocked", "Codex 认证失败。"));
    steps.push(step(isAgent ? "delegation" : "invocation", isAgent ? "原生委派" : "原生激活", "blocked", "未执行。"));
    return { steps, files, nativeEvents: events };
  }
  const delegationEvidence = isAgent
    ? events.some((event) => event.startsWith("collab_tool_call:") && event.includes(name))
    : hasSuccessfulExactSkillRead(parsed.commandEvents, name, context.project.path);
  steps.push(
    step(
      isAgent ? "delegation" : "invocation",
      isAgent ? "原生委派" : "原生激活",
      delegationEvidence ? "pass" : "not_run",
      delegationEvidence
        ? isAgent
          ? "检测到带目标名称的 collab_tool_call 委派事件。"
          : `检测到宿主记录读取 ${name}/SKILL.md 的命令事件。`
        : "没有原生委派/激活事件；输出标记不算证据。",
      "output.txt"
    )
  );
  if (result.timedOut) steps.push(step("timeout", "超时", "fail", "Codex 调用超时。"));
  return { steps, files, nativeEvents: events };
}

async function runGemini(context: VerifyContext, status: PlatformStatus): Promise<PlatformRun> {
  const steps: VerificationStep[] = [];
  const files: Record<string, string> = {};
  const events: string[] = [];
  const name = context.definition.spec.name;
  const isAgent = context.definition.spec.kind === "subagent";
  const discoveryCommand = isAgent
    ? ["agents", "list"]
    : ["skills", "list"];
  const discovery = await run("gemini", ["--skip-trust", ...discoveryCommand], {
    cwd: context.project.path,
    timeoutMs: 60_000,
    maxOutput: 500_000
  });
  files["discovery.txt"] = `${discovery.stdout}\n${discovery.stderr}`;
  const discoveryText = `${discovery.stdout}\n${discovery.stderr}`;
  events.push(discovery.exitCode === 0 ? "discovery:ok" : "discovery:failed");
  if (authBlocked(discoveryText)) {
    steps.push(
      step("auth", "账号状态", "blocked", status.authDetail || "Gemini CLI 在当前账号层级不可用。", "discovery.txt")
    );
    steps.push(step("role", "加载角色", "blocked", "认证在角色发现之前失败。", "discovery.txt"));
    steps.push(step(isAgent ? "delegation" : "invocation", isAgent ? "原生委派" : "原生激活", "blocked", "未执行。"));
    return { steps, files, nativeEvents: events };
  }
  const discovered = discoveryText.includes(name);
  steps.push(
    step(
      "role",
      isAgent ? "子代理加载角色" : "Skill 加载角色",
      discovered ? "pass" : isAgent ? "not_run" : "fail",
      discovered
        ? `gemini ${discoveryCommand.join(" ")} 列出 "${name}"。`
        : isAgent
          ? "当前 CLI 没有可靠的 agent 列表证据；必须通过 @name 调用验证。"
          : `gemini skills list 未列出 "${name}"。`,
      "discovery.txt"
    )
  );

  const input = isAgent ? `@${name} ${context.prompt}${geminiHint(context.definition)}` : context.prompt;
  const result = await run("gemini", ["-p", "", "--skip-trust", "--output-format", "json"], {
    cwd: context.project.path,
    timeoutMs: 240_000,
    maxOutput: 1_500_000,
    input
  });
  files["command.txt"] = `gemini -p "<probe>" --skip-trust --output-format json`;
  files["stdout.txt"] = result.stdout;
  files["stderr.txt"] = result.stderr;
  files["output.txt"] = `${result.stdout}\n${result.stderr}`;
  files["final-answer.txt"] = geminiText(result.stdout);
  const text = `${geminiText(result.stdout)}\n${result.stderr}`;
  const nativeGemini = geminiEvents(result.stdout);
  events.push(...nativeGemini);
  events.push(result.exitCode === 0 ? "turn:ok" : "turn:failed");
  if (authBlocked(text)) {
    steps.push(step("auth", "账号状态", "blocked", "Gemini CLI 在当前账号层级不可用。", "output.txt"));
    steps.push(step(isAgent ? "delegation" : "invocation", isAgent ? "原生委派" : "原生激活", "blocked", "未执行。"));
    return { steps, files, nativeEvents: events };
  }
  const normalizedEvents = nativeGemini.map((event) => event.split(String.fromCharCode(92)).join("/"));
  const activated = isAgent
    ? normalizedEvents.some((event) => /agent|delegat|subagent/i.test(event) && event.includes(name))
    : normalizedEvents.some(
        (event) => /tool|function|call|event/i.test(event) && (event.includes(name) || event.includes("SKILL.md"))
      );
  steps.push(
    step(
      isAgent ? "delegation" : "invocation",
      isAgent ? "原生委派" : "原生激活",
      activated ? "pass" : "not_run",
      activated
        ? `Gemini 原生事件包含 ${name} 的委派/激活线索；仍需输出与语义判读。`
        : "CLI 输出没有可核验的委派/激活事件；@name 提示与文本输出不能证明原生委派。"
    )
  );
  return { steps, files, nativeEvents: events };
}

/** Exposed for isolated tests and defer-free QA. */
export const __test = {
  normalizeClaudeOutput,
  codexMessages,
  hasSuccessfulExactSkillRead,
  geminiText,
  geminiEvents,
  overallStatus,
  overallTier,
  parseSemantics,
  finalAnswerText,
  probePrompt,
  hashWatched
};
