import fs from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import {
  PLATFORMS,
  type Definition,
  type Deployment,
  type DeploymentPlan,
  type FilePlan,
  type Platform,
  type PlatformPlan,
  type PlatformStatus,
  type Project
} from "../../../shared/contracts.js";
import { DATA_DIR } from "../config.js";
import { db } from "../db.js";
import { capabilitiesFor, renderArtifact } from "./platforms.js";
import { assertAllowedArtifactPath, isInside, safeTarget } from "../paths.js";
import {
  deploymentPreviousContent,
  findManagedDeployment,
  getDefinition,
  getDeployment,
  getProject,
  insertDeployment,
  listDeployments,
  markDeploymentPartial,
  markDeploymentUndone,
  setDefinitionStatus
} from "../repo.js";
import {
  atomicWrite,
  newId,
  nowIso,
  pathExists,
  readIfExists,
  sha256,
  stableJson
} from "../util.js";

export class DeployError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

type JournalEntry = {
  platform: Platform;
  relativePath: string;
  target: string;
  previousContent: string | null;
  deploymentId: string | null;
  written: boolean;
};

type Journal = {
  id: string;
  projectPath: string;
  definitionId: string;
  revision: number;
  entries: JournalEntry[];
  status: "pending" | "done" | "rolled_back";
};

function journalPath(id: string): string {
  return path.join(DATA_DIR, "work", `${id}.journal.json`);
}

function saveJournal(journal: Journal): void {
  const file = journalPath(journal.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(journal, null, 2), "utf8");
}

async function removeJournal(id: string): Promise<void> {
  await fs.promises.rm(journalPath(id), { force: true });
}

function patchFor(relativePath: string, current: string | null, next: string): string {
  if (current === null) {
    return `--- /dev/null\n+++ b/${relativePath}\n${next
      .split(/\r?\n/)
      .map((line) => `+${line}`)
      .join("\n")}`;
  }
  return createTwoFilesPatch(relativePath, relativePath, current, next, "current", "candidate", {
    context: 4
  });
}

export async function buildDeploymentPlan(
  project: Project,
  definition: Definition,
  requestedPlatforms: Platform[],
  statuses: PlatformStatus[] = []
): Promise<DeploymentPlan> {
  const platforms = requestedPlatforms.length ? requestedPlatforms : [...PLATFORMS];
  const unique = [...new Set(platforms)];
  const warnings: string[] = [];
  const plans: PlatformPlan[] = [];

  for (const platform of unique) {
    const capability = capabilitiesFor(platform).find(
      (item) => item.artifactType === definition.spec.kind
    );
    if (!capability) throw new DeployError(`平台 ${platform} 不支持该产物类型`, 400);

    const rendered = renderArtifact(platform, definition.spec.kind, definition.spec);
    assertAllowedArtifactPath(rendered.relativePath);
    const target = await safeTarget(project.path, rendered.relativePath);
    const current = await readIfExists(target);
    const currentHash = current === null ? null : sha256(current);
    const nextHash = sha256(rendered.content);
    let action: FilePlan["action"];
    let note: string | null = null;

    if (current === null) {
      action = "create";
    } else if (currentHash === nextHash) {
      action = "unchanged";
      note = "目标文件内容已与候选定义一致。";
    } else {
      const managed = findManagedDeployment(platform, rendered.relativePath, project.id);
      if (!managed) {
        action = "conflict";
        note = "目标文件已存在，且不是本应用部署的；不会覆盖。";
      } else if (managed.definitionId !== definition.id) {
        action = "conflict";
        note = "该路径由同项目的另一个定义管理；请先处理名称冲突。";
      } else if (managed.contentHash !== currentHash) {
        action = "conflict";
        note = "文件在部署后被外部修改；请先对比并决定是否放弃外部改动。";
      } else {
        action = "update";
      }
    }

    const notes: string[] = [...rendered.warnings];
    if (!capability.supported) {
      action = "blocked";
      notes.push(capability.reason);
    }
    const cliStatus = statuses.find((status) => status.platform === platform);
    if (cliStatus && !cliStatus.installed) {
      notes.push(`${platform} CLI 未安装：文件仍可写入，但无法在本机原生验证。`);
    }
    if (platform === "codex" && definition.spec.kind === "subagent") {
      const codexVersion = cliStatus?.version ?? "当前版本";
      notes.push(
        `${codexVersion} 是否加载 .codex/agents 由部署后的原生 probe 决定；未取得父 Agent 委派事件前不会标记通过，文件仍会生成。`
      );
    }
    if (definition.spec.kind === "skill") {
      notes.push("Skill 的文字限制是指令，不是沙箱；主 Agent 仍拥有其运行环境的全部权限。");
    }
    if (note) notes.push(note);

    const filePlan: FilePlan = {
      platform,
      artifactType: definition.spec.kind,
      relativePath: rendered.relativePath,
      absolutePath: target,
      action,
      currentHash,
      nextHash,
      currentContent: current,
      nextContent: rendered.content,
      patch: patchFor(rendered.relativePath, current, rendered.content),
      note
    };

    let platformStatus: PlatformPlan["status"] = "ready";
    if (action === "conflict" || action === "blocked") platformStatus = "needs_attention";
    if (!capability.supported) platformStatus = "unsupported";

    plans.push({ platform, status: platformStatus, capability, files: [filePlan], notes });
  }

  for (const plan of plans) {
    if (plan.files.some((file) => file.action === "conflict")) {
      warnings.push(`${plan.platform}：存在文件冲突，部署会被拒绝，直到冲突解决。`);
    }
  }
  if (definition.spec.kind === "subagent") {
    warnings.push(
      "平台能力不等价：Claude/Gemini 的 tools 列表由运行时限制；Codex 只继承父会话权限，不能伪造独立只读。"
    );
  } else {
    warnings.push("Skills 在所有平台都是指令约束，不是权限沙箱。");
  }

  const planHash = sha256(
    stableJson({
      definitionId: definition.id,
      revision: definition.revision,
      projectId: project.id,
      projectPath: project.path,
      files: plans.map((plan) => ({
        platform: plan.platform,
        relativePath: plan.files[0]?.relativePath,
        action: plan.files[0]?.action,
        currentHash: plan.files[0]?.currentHash,
        nextHash: plan.files[0]?.nextHash
      }))
    })
  );

  return {
    planHash,
    definitionId: definition.id,
    projectId: project.id,
    projectPath: project.path,
    revision: definition.revision,
    createdAt: nowIso(),
    platforms: plans,
    warnings
  };
}

async function rollbackJournal(journal: Journal, projectReal: string): Promise<void> {
  for (const entry of [...journal.entries].reverse()) {
    if (!entry.written) continue;
    const target = await safeTarget(projectReal, entry.relativePath);
    if (entry.previousContent === null) {
      await fs.promises.rm(target, { force: true });
    } else {
      await atomicWrite(target, entry.previousContent);
    }
    entry.written = false;
    saveJournal(journal);
  }
  journal.status = "rolled_back";
  saveJournal(journal);
}

export async function applyDeploymentPlan(
  project: Project,
  definition: Definition,
  plan: DeploymentPlan,
  selectedPlatforms: Platform[],
  statuses: PlatformStatus[] = []
): Promise<{ deployments: Deployment[]; warnings: string[] }> {
  const fresh = await buildDeploymentPlan(project, definition, selectedPlatforms, statuses);
  if (fresh.planHash !== plan.planHash) {
    throw new DeployError("项目文件在审阅后发生了变化；请重新查看 diff 再确认。", 409);
  }
  const selected = new Set(selectedPlatforms);
  const chosen = fresh.platforms.filter((item) => selected.has(item.platform));
  if (!chosen.length) throw new DeployError("没有选择任何平台", 400);
  for (const item of chosen) {
    for (const file of item.files) {
      if (file.action === "conflict") {
        throw new DeployError(`${item.platform}：${file.note ?? "文件冲突"}`, 409);
      }
      if (file.action === "blocked") {
        throw new DeployError(`${item.platform}：该产物在当前能力下被阻止。`, 409);
      }
    }
  }

  const id = newId("dep");
  const journal: Journal = {
    id,
    projectPath: project.path,
    definitionId: definition.id,
    revision: definition.revision,
    entries: chosen.flatMap((item) =>
      item.files
        .filter((file) => file.action === "create" || file.action === "update")
        .map((file) => ({
          platform: item.platform,
          relativePath: file.relativePath,
          target: file.absolutePath,
          previousContent: file.currentContent,
          deploymentId: null,
          written: false
        }))
    ),
    status: "pending"
  };
  saveJournal(journal);

  const deployments: Deployment[] = [];
  const warnings: string[] = [];
  try {
    for (const item of chosen) {
      for (const file of item.files) {
        if (file.action === "unchanged") {
          warnings.push(`${item.platform}：${file.relativePath} 已是目标内容，未重复写入。`);
          continue;
        }
        const entry = journal.entries.find(
          (candidate) =>
            candidate.platform === item.platform && candidate.relativePath === file.relativePath
        );
        if (!entry) continue;

        const current = await readIfExists(file.absolutePath);
        const currentHash = current === null ? null : sha256(current);
        if (currentHash !== file.currentHash) {
          throw new DeployError(
            `${item.platform}：${file.relativePath} 在写入前被改动，已停止。`,
            409
          );
        }

        const backupDir = path.join(id, item.platform, path.dirname(file.relativePath));
        const backupPath =
          current === null
            ? null
            : path.join(DATA_DIR, "backups", backupDir, path.basename(file.relativePath));
        if (backupPath) {
          await fs.promises.mkdir(path.dirname(backupPath), { recursive: true });
          await fs.promises.writeFile(backupPath, current ?? "", "utf8");
        }

        // Journal the intent before the write. A crash after the rename but before
        // this flag used to leave the new file in place with no recovery entry.
        const deployment = insertDeployment({
          definitionId: definition.id,
          revision: definition.revision,
          platform: item.platform,
          artifactType: definition.spec.kind,
          relativePath: file.relativePath,
          contentHash: file.nextHash,
          previousHash: file.currentHash,
          previousContent: file.currentContent,
          backupPath,
          status: "partial"
        });
        entry.deploymentId = deployment.id;
        entry.written = true;
        saveJournal(journal);
        await atomicWrite(file.absolutePath, file.nextContent);
        db().prepare("UPDATE deployments SET status = 'deployed' WHERE id = ?").run(deployment.id);
        deployments.push({ ...deployment, status: "deployed" });
      }
    }
    journal.status = "done";
    saveJournal(journal);
    await removeJournal(id);

    if (listDeployments(definition.id).some((item) => item.status === "deployed")) {
      setDefinitionStatus(definition.id, "deployed");
    }
    return { deployments, warnings };
  } catch (error) {
    await rollbackJournal(journal, project.path);
    for (const entry of journal.entries) {
      if (entry.deploymentId) markDeploymentPartial(entry.deploymentId);
    }
    await removeJournal(id);
    throw error;
  }
}

export async function undoDeployment(deploymentId: string): Promise<Deployment> {
  const row = getDeployment(deploymentId);
  if (!row) throw new DeployError("部署记录不存在", 404);
  if (row.status !== "deployed") throw new DeployError("该部署已撤销或处于冲突状态", 409);

  const definition = getDefinition(row.definitionId);
  if (!definition) throw new DeployError("定义不存在", 404);
  const project = getProject(definition.projectId);
  if (!project) throw new DeployError("项目不存在", 404);

  const target = await safeTarget(project.path, row.relativePath);
  const current = await readIfExists(target);
  if (current === null || sha256(current) !== row.contentHash) {
    throw new DeployError(
      "目标文件在部署后被外部修改或删除；为避免覆盖用户改动，撤销已停止。请先对比文件。",
      409
    );
  }

  const previous = deploymentPreviousContent(deploymentId);
  if (previous === null) {
    await fs.promises.rm(target, { force: true });
    await removeEmptySkillDir(project.path, row.relativePath);
  } else {
    await atomicWrite(target, previous);
  }
  markDeploymentUndone(deploymentId);
  const remaining = listDeployments(row.definitionId).filter((item) => item.status === "deployed");
  if (!remaining.length) setDefinitionStatus(row.definitionId, "ready");
  return { ...row, status: "undone", undoneAt: nowIso() };
}

async function removeEmptySkillDir(projectPath: string, relativePath: string): Promise<void> {
  if (!relativePath.endsWith("/SKILL.md")) return;
  const dir = path.dirname(path.resolve(projectPath, relativePath));
  if (!isInside(dir, projectPath)) return;
  try {
    const entries = await fs.promises.readdir(dir);
    if (!entries.length) await fs.promises.rmdir(dir);
  } catch {
    // best effort
  }
}

export async function detectExternalChanges(
  definition: Definition,
  project: Project
): Promise<string[]> {
  const conflicts: string[] = [];
  // listDeployments is newest-first. A file updated through r2/r3 has older
  // deployment rows whose hashes are historical; only the newest row per path
  // may decide whether the current file was edited outside the app.
  const seen = new Set<string>();
  const deployments = listDeployments(definition.id).filter((item) => {
    if (item.status !== "deployed") return false;
    const key = `${item.platform}:${item.relativePath}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  for (const deployment of deployments) {
    const target = await safeTarget(project.path, deployment.relativePath);
    const current = await readIfExists(target);
    if (current === null || sha256(current) !== deployment.contentHash) {
      conflicts.push(deployment.relativePath);
    }
  }
  return conflicts;
}

export async function recoverJournals(): Promise<string[]> {
  const dir = path.join(DATA_DIR, "work");
  if (!fs.existsSync(dir)) return [];
  const recovered: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".journal.json")) continue;
    const file = path.join(dir, name);
    try {
      const journal = JSON.parse(fs.readFileSync(file, "utf8")) as Journal;
      if (journal.status !== "pending") {
        await fs.promises.rm(file, { force: true });
        continue;
      }
      const projectReal = await fs.promises.realpath(journal.projectPath);
      await rollbackJournal(journal, projectReal);
      await fs.promises.rm(file, { force: true });
      recovered.push(name);
    } catch {
      // Leave unreadable journals for inspection.
    }
  }
  return recovered;
}

export async function cleanStaleBackups(): Promise<number> {
  const root = path.join(DATA_DIR, "backups");
  if (!fs.existsSync(root)) return 0;
  let removed = 0;
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  for (const entry of fs.readdirSync(root)) {
    const full = path.join(root, entry);
    try {
      const stat = await fs.promises.stat(full);
      if (stat.isDirectory() && stat.mtimeMs < cutoff) {
        await fs.promises.rm(full, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // ignore
    }
  }
  return removed;
}

export async function targetExists(projectPath: string, relativePath: string): Promise<boolean> {
  const target = await safeTarget(projectPath, relativePath);
  return pathExists(target);
}
