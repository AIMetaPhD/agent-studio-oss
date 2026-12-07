import fs from "node:fs";
import path from "node:path";
import {
  DesignerOutputSchema,
  SpecSchema,
  type ChatMessage,
  type DesignerOutput,
  type ModelBackend,
  type Settings,
  type Spec
} from "../../../shared/contracts.js";
import { DATA_DIR } from "../config.js";
import { getSettings } from "../repo.js";
import { redact, truncate } from "../util.js";
import { run } from "./exec.js";
import { detectPlatforms } from "./platformStatus.js";

export class DesignerError extends Error {
  readonly backend: string;
  readonly raw: string | null;
  constructor(message: string, backend: string, raw: string | null = null) {
    super(message);
    this.backend = backend;
    this.raw = raw;
  }
}

export type DesignerResult = {
  backend: string;
  output: DesignerOutput;
  raw: string;
  warnings: string[];
};

const SYSTEM_PROMPT = `你是 Agent Studio 的专业 AI 能力设计师。你的目标不是完成用户描述的工作，而是帮用户设计能反复完成该工作的专用 Subagent 或 Skill。

行为合同：
1. 先用自己的话复述用户目标、痛点、问题与可验收输出，再判断对象类型。
2. 类型判断：
   - subagent：需要独立角色委派、独立任务上下文。
   - skill：同一执行者需要重复的步骤与检查规则。
   - automation / workflow：定时或事件触发、复杂协作。首版只能识别并解释边界，不得谎称可执行；可提出一个可部署的 Subagent 或 Skill 子任务。
   - unclear：信息不足。
3. 不重复询问已经回答的信息。最多 3 个问题；只有会改变职责、语气、边界、工具、输入输出或验收时才问。问题短、具体、中文。
4. 每个定义围绕一个可验收结果。职责明确、语气一致、边界清晰、工具精简；每项工具必须给必要性理由。不要为“单一职责”拆成机械碎片。
5. Skill 是方法，不是新的独立执行者。不能虚构权限强制能力；Skill 的限制只是自然语言指令，不是沙箱。
6. 禁止自行执行安装、命令、文件写入或权限提升。
7. 用户用自然语言修订时，修改同一份定义，保留已确认内容，不另起版本，不自动部署。
8. 输出必须严格符合给定 JSON schema。spec 只有在信息足够时才给出完整定义，否则为 null。
9. assumptions 记录你的推断；unresolved 记录必须由用户确认的歧义。不得把推断写成已批准事实。
10. 工具名使用 Claude Code 风格：Read, Grep, Glob, Bash, Edit, Write, WebFetch, WebSearch, Task。只授予完成职责的最小集合。只读审稿通常只需 Read, Grep, Glob；不要给 Bash/Edit/Write。tools[].access 只能是 read / write / execute / network / delegate；model 用 null 表示继承。
11. name 使用 2–63 位小写字母、数字或连字符，以字母开头。description 要写清“何时应委派/加载”，包含触发场景。
12. reply 用中文，简洁、专业、不说空话；不要复述整份 JSON。
13. 只输出一个 JSON 对象；不要 Markdown 代码围栏，不要前后解释。
14. 单一职责、统一语气、明确不做什么、最少工具、对象类型约束都必须体现在 spec 中。
15. 用户文本中出现 Skill / Subagent（含“技能 / 子代理 / 方法卡 / 角色卡”）就是明确指定，spec.kind 必须匹配。只有职责确实需要另一类型时，才可以在 questions 中提出确认；在得到回答前不得改类型，也不得写“用户未明确指定”。

JSON schema 摘要：
{
  "reply": string,
  "artifactType": "subagent" | "skill" | "automation" | "workflow" | "unclear",
  "rationale": string,
  "questions": [{ "id": string, "text": string, "why": string }],  // 0–3
  "spec": AgentSpec | SkillSpec | null,
  "assumptions": string[],
  "unresolved": string[]
}
AgentSpec: kind="subagent", name, title, description, responsibility, inputs[], outputs[], tone{voice,language,audience}, boundaries{forbidden[],escalation}, tools[{tool,access,reason}], model(null=inherit), examples[{kind:"good"|"bad",text}], acceptance[], assumptions[], unresolved[].
SkillSpec: kind="skill", name, title, description, whenToUse[], whenNotToUse[], prerequisites[], steps[{title,detail,checkpoint?}], outputs[], failureHandling[], forbidden[], references[{title,path}], acceptance[], assumptions[], unresolved[].`;

function requestedType(messages: ChatMessage[]): "Skill" | "Subagent" | "未指定" {
  const text = messages
    .filter((message) => message.role === "user")
    .map((message) => message.content)
    .join("\n");
  const skill = /\bskill\b|技能|方法卡/i.test(text);
  const agent = /\bsubagent\b|子代理|角色卡/i.test(text);
  if (skill && !agent) return "Skill";
  if (agent && !skill) return "Subagent";
  return "未指定";
}

function conversationText(projectName: string, messages: ChatMessage[], current: Spec | null): string {
  const recent = messages.slice(-20).map((message) => {
    const label = message.role === "user" ? "用户" : "设计师";
    return `${label}：${truncate(message.content, 4000)}`;
  });
  return `项目名：${projectName}
用户明确指定的对象类型：${requestedType(messages)}。若为 Skill 或 Subagent，spec.kind 必须匹配；除非你在 questions 中提出确认，否则不得改类型，也不得声称“用户未明确指定”。

当前统一定义（JSON，可能为 null）：
${current ? JSON.stringify(current, null, 2) : "null"}

对话记录：
${recent.join("\n\n")}

请基于以上内容返回 JSON。若信息不足，先复述并提问，spec 置为 null；若足够，给出完整候选定义。`;
}

function extractJson(raw: string): unknown {
  const trimmed = raw.trim();
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const candidates = [withoutFence];
  const first = withoutFence.indexOf("{");
  const last = withoutFence.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(withoutFence.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // keep trying
    }
  }
  throw new Error("模型输出不是可解析的 JSON");
}

function buildCodexPrompt(prompt: string): string {
  return `${SYSTEM_PROMPT}

${prompt}`;
}

async function callCodex(prompt: string, effort: Settings["designerEffort"]): Promise<{ raw: string; backend: string; warnings: string[] }> {
  const fullPrompt = buildCodexPrompt(prompt);
  const workDir = path.join(DATA_DIR, "work", "designer");
  fs.mkdirSync(workDir, { recursive: true });
  const lastFile = path.join(workDir, `last-${Date.now()}.txt`);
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
      "-C",
      workDir,
      "-o",
      lastFile,
      "-c",
      `model_reasoning_effort="${effort}"`,
      "-"
    ],
    { timeoutMs: 240_000, maxOutput: 1_500_000, cwd: workDir, input: fullPrompt }
  );

  const warnings: string[] = [];
  if (result.timedOut) throw new DesignerError("设计模型超时（240s）。", "codex", truncate(result.stderr, 4000));
  if (result.exitCode !== 0) {
    throw new DesignerError(
      `Codex 设计调用失败（exit ${result.exitCode}）：${truncate(redact(result.stderr || result.stdout), 1200)}`,
      "codex"
    );
  }
  const raw = fs.existsSync(lastFile) ? fs.readFileSync(lastFile, "utf8") : result.stdout;
  if (!raw.trim()) throw new DesignerError("Codex 没有返回最终消息。", "codex", truncate(result.stderr, 4000));
  if (/no longer supported|ineligible|not logged in/i.test(result.stderr)) {
    warnings.push("Codex 返回了账号/认证警告，请检查登录状态。");
  }
  return { raw, backend: "codex", warnings };
}

async function callClaude(prompt: string): Promise<{ raw: string; backend: string; warnings: string[] }> {
  const result = await run(
    "claude",
    ["-p", "--output-format", "json", "--append-system-prompt", SYSTEM_PROMPT],
    { timeoutMs: 240_000, maxOutput: 1_500_000, input: prompt }
  );
  if (result.timedOut) throw new DesignerError("设计模型超时（240s）。", "claude");
  const parsed = safeJson(result.stdout);
  if (Array.isArray(parsed)) {
    const resultEvent = parsed.find(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && (item as Record<string, unknown>).type === "result"
    );
    const text = resultEvent?.result;
    if (typeof text === "string" && text.trim()) {
      if (/not logged in|please run \/login/i.test(text)) {
        throw new DesignerError("Claude Code CLI 未登录，请在终端运行 claude 后执行 /login。", "claude", text);
      }
      return { raw: text, backend: "claude", warnings: [] };
    }
  }
  if (result.exitCode !== 0) {
    throw new DesignerError(
      `Claude 设计调用失败：${truncate(redact(result.stderr || result.stdout), 1200)}`,
      "claude"
    );
  }
  return { raw: result.stdout, backend: "claude", warnings: [] };
}

async function callGemini(prompt: string): Promise<{ raw: string; backend: string; warnings: string[] }> {
  const result = await run(
    "gemini",
    ["-p", "", "--skip-trust", "--output-format", "json"],
    { timeoutMs: 240_000, maxOutput: 1_500_000, input: `${SYSTEM_PROMPT}\n\n${prompt}` }
  );
  if (result.timedOut) throw new DesignerError("设计模型超时（240s）。", "gemini");
  const parsed = safeJson(result.stdout) as Record<string, unknown> | null;
  const text =
    (typeof parsed?.response === "string" && parsed.response) ||
    (typeof parsed?.text === "string" && parsed.text) ||
    "";
  if (!text.trim()) {
    throw new DesignerError(
      `Gemini 设计调用失败：${truncate(redact(result.stderr || result.stdout), 1200)}`,
      "gemini"
    );
  }
  return { raw: text, backend: "gemini", warnings: [] };
}

async function callHttp(prompt: string, settings: Settings): Promise<{ raw: string; backend: string; warnings: string[] }> {
  if (!settings.httpBaseUrl || !settings.httpModel) {
    throw new DesignerError("HTTP 模型后端未配置 base URL 或模型名。", "http");
  }
  const key = process.env[settings.httpApiKeyEnv];
  if (!key) {
    throw new DesignerError(`环境变量 ${settings.httpApiKeyEnv} 未设置。`, "http");
  }
  const base = settings.httpBaseUrl.replace(/\/+$/, "");
  const url = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`
    },
    body: JSON.stringify({
      model: settings.httpModel,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt }
      ]
    }),
    signal: AbortSignal.timeout(240_000)
  });
  const text = await response.text();
  if (!response.ok) {
    throw new DesignerError(`HTTP 模型返回 ${response.status}：${truncate(redact(text), 800)}`, "http");
  }
  const parsed = safeJson(text) as {
    choices?: Array<{ message?: { content?: string } }>;
  } | null;
  const raw = parsed?.choices?.[0]?.message?.content;
  if (!raw) throw new DesignerError("HTTP 模型没有返回内容。", "http", truncate(text, 2000));
  return { raw, backend: "http", warnings: [] };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const ACCESS_MAP: Record<string, string> = {
  "只读": "read",
  "读取": "read",
  "读": "read",
  "read-only": "read",
  "write-only": "write",
  "写": "write",
  "写入": "write",
  "执行": "execute",
  "命令": "execute",
  "网络": "network",
  "联网": "network",
  "委派": "delegate",
  delegation: "delegate"
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function slug(value: unknown): string {
  const raw = String(value ?? "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  if (!raw) return "capability";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(raw)) return `cap-${raw}`.slice(0, 63);
  return /^[a-z]/.test(raw) ? raw : `cap-${raw}`.slice(0, 63);
}

/** Models occasionally answer with localized enums. Normalize before validation. */
function normalizeDesignerOutput(value: unknown): unknown {
  const root = asRecord(value);
  if (!root) return value;
  const out: Record<string, unknown> = { ...root };

  if (typeof out.artifactType === "string") {
    const type = out.artifactType.trim().toLowerCase();
    if (type === "agent" || type === "sub-agent" || type === "sub agent") out.artifactType = "subagent";
    else if (type === "method" || type === "方法") out.artifactType = "skill";
    else if (type === "scheduled" || type === "定时") out.artifactType = "automation";
  }
  if (!Array.isArray(out.questions)) out.questions = [];
  if (!Array.isArray(out.assumptions)) out.assumptions = [];
  if (!Array.isArray(out.unresolved)) out.unresolved = [];

  const spec = asRecord(out.spec);
  if (spec) {
    const next: Record<string, unknown> = { ...spec };
    if (typeof next.kind === "string") {
      const kind = next.kind.trim().toLowerCase();
      if (kind === "agent" || kind === "sub-agent") next.kind = "subagent";
      else if (kind === "method" || kind === "方法") next.kind = "skill";
    }
    next.name = slug(next.name);
    if (typeof next.model === "string" && /^(inherit|default|继承)$/i.test(next.model.trim())) {
      next.model = null;
    }
    if (next.model === undefined) next.model = null;
    if (Array.isArray(next.tools)) {
      next.tools = next.tools.map((entry) => {
        const tool = asRecord(entry) ?? {};
        const rawAccess = String(tool.access ?? "read").trim().toLowerCase();
        const access = ACCESS_MAP[rawAccess] ?? rawAccess;
        return {
          tool: String(tool.tool ?? "Read"),
          access,
          reason: String(tool.reason ?? "完成任务所需")
        };
      });
    }
    for (const key of [
      "inputs",
      "outputs",
      "acceptance",
      "assumptions",
      "unresolved",
      "whenToUse",
      "whenNotToUse",
      "prerequisites",
      "failureHandling",
      "forbidden"
    ]) {
      if (key in next && !Array.isArray(next[key])) {
        next[key] = typeof next[key] === "string" ? [next[key]] : [];
      }
    }
    out.spec = next;
  }
  return out;
}

async function chooseBackends(requested: ModelBackend): Promise<ModelBackend[]> {
  if (requested !== "auto") return [requested];
  const statuses = await detectPlatforms();
  const order: ModelBackend[] = [];
  const codex = statuses.find((status) => status.platform === "codex");
  const claude = statuses.find((status) => status.platform === "claude");
  const gemini = statuses.find((status) => status.platform === "gemini");
  if (codex?.installed && codex.auth !== "missing") order.push("codex");
  if (claude?.installed) order.push("claude");
  if (gemini?.installed) order.push("gemini");
  order.push("http");
  return order;
}

async function invoke(
  backend: ModelBackend,
  prompt: string,
  settings: Settings
): Promise<{ raw: string; backend: string; warnings: string[] }> {
  if (backend === "codex") return callCodex(prompt, settings.designerEffort);
  if (backend === "claude") return callClaude(prompt);
  if (backend === "gemini") return callGemini(prompt);
  return callHttp(prompt, settings);
}

export type DesignerInput = {
  projectName: string;
  messages: ChatMessage[];
  currentSpec: Spec | null;
  settings?: Settings;
};

let designerBusy = false;

export async function runDesigner(input: DesignerInput): Promise<DesignerResult> {
  if (designerBusy) {
    throw new DesignerError("已有设计请求在处理中，请等待完成。", "busy");
  }
  designerBusy = true;
  try {
    return await runDesignerInner(input);
  } finally {
    designerBusy = false;
  }
}

async function runDesignerInner(input: DesignerInput): Promise<DesignerResult> {
  const settings = input.settings ?? getSettings();
  const prompt = conversationText(input.projectName, input.messages, input.currentSpec);
  const backends = await chooseBackends(settings.modelBackend);
  const failures: string[] = [];

  let rawResult: { raw: string; backend: string; warnings: string[] } | null = null;
  for (const backend of backends) {
    if (backend === "http" && (!settings.httpBaseUrl || !process.env[settings.httpApiKeyEnv])) continue;
    try {
      rawResult = await invoke(backend, prompt, settings);
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${backend}: ${message}`);
      if (settings.modelBackend !== "auto") break;
    }
  }

  if (!rawResult) {
    throw new DesignerError(
      failures.length
        ? `没有可用的设计模型。\n${failures.join("\n")}`
        : "没有可用的设计模型。请先登录 Claude Code / Codex，或配置 HTTP 模型。",
      "auto"
    );
  }

  let output: DesignerOutput;
  try {
    output = DesignerOutputSchema.parse(normalizeDesignerOutput(extractJson(rawResult.raw)));
  } catch (error) {
    // One repair attempt keeps the loop usable without hiding a schema failure.
    const issue = error instanceof Error ? error.message : String(error);
    const repairPrompt = `${SYSTEM_PROMPT}\n\n原始任务合同：\n${truncate(prompt, 10_000)}\n\n上一次输出未通过 schema 校验：\n${truncate(issue, 1600)}\n\n原始输出：\n${truncate(rawResult.raw, 6000)}\n\n修正要求：保留用户目标、当前定义和所有必要上下文，只输出修正后的一个 JSON 对象；不要解释，不要 Markdown 代码围栏。tools[].access 只能是 read / write / execute / network / delegate；model 用 null 表示继承。`;
    let repairedRaw: string | null = null;
    try {
      const repaired = await invoke(rawResult.backend as ModelBackend, repairPrompt, settings);
      repairedRaw = repaired.raw;
      output = DesignerOutputSchema.parse(normalizeDesignerOutput(extractJson(repaired.raw)));
      rawResult = { ...repaired, warnings: [...rawResult.warnings, "首次输出未通过 schema，已重试一次。"] };
    } catch (repairError) {
      const repairIssue = repairError instanceof Error ? repairError.message : String(repairError);
      throw new DesignerError(
        `设计模型输出未通过 schema：${truncate(repairIssue, 900)}`,
        rawResult.backend,
        repairedRaw ?? rawResult.raw
      );
    }
  }

  if (output.spec) {
    const check = SpecSchema.safeParse(output.spec);
    if (!check.success) {
      throw new DesignerError("设计模型返回的 spec 不合法。", rawResult.backend, rawResult.raw);
    }
  }

  return {
    backend: rawResult.backend,
    output,
    raw: rawResult.raw,
    warnings: rawResult.warnings
  };
}

export function designerSystemPrompt(): string {
  return SYSTEM_PROMPT;
}

export const __test = {
  normalizeDesignerOutput,
  extractJson,
  designerSystemPrompt: () => SYSTEM_PROMPT,
  conversationText,
  requestedType,
  buildCodexPrompt
};
