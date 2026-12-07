import fs from "node:fs";
import { db } from "./db.js";
import {
  DEFAULT_SETTINGS,
  DefinitionSchema,
  InterviewSchema,
  ProjectSchema,
  RevisionSchema,
  SettingsSchema,
  SpecSchema,
  VerificationSchema,
  type ArtifactType,
  type ChatMessage,
  type Definition,
  type Deployment,
  type DesignerOutput,
  type Interview,
  type Platform,
  type Project,
  type Revision,
  type Settings,
  type Spec,
  type Verification
} from "../../shared/contracts.js";
import { newId, nowIso } from "./util.js";

type Row = Record<string, unknown>;

function str(row: Row, key: string): string {
  return String(row[key] ?? "");
}

function nullableStr(row: Row, key: string): string | null {
  const value = row[key];
  return value === null || value === undefined ? null : String(value);
}

function num(row: Row, key: string): number {
  return Number(row[key] ?? 0);
}

/* ----------------------------- projects ----------------------------- */

export function listProjects(): Project[] {
  const rows = db().prepare("SELECT * FROM projects ORDER BY last_opened_at DESC").all() as Row[];
  return rows.map((row) => {
    const project = {
      id: str(row, "id"),
      name: str(row, "name"),
      path: str(row, "path"),
      exists: fs.existsSync(str(row, "path")),
      createdAt: str(row, "created_at"),
      lastOpenedAt: str(row, "last_opened_at")
    };
    return ProjectSchema.parse(project);
  });
}

export function getProject(id: string): Project | null {
  const row = db().prepare("SELECT * FROM projects WHERE id = ?").get(id) as Row | undefined;
  if (!row) return null;
  return ProjectSchema.parse({
    id: str(row, "id"),
    name: str(row, "name"),
    path: str(row, "path"),
    exists: fs.existsSync(str(row, "path")),
    createdAt: str(row, "created_at"),
    lastOpenedAt: str(row, "last_opened_at")
  });
}

export function findProjectByPath(projectPath: string): Project | null {
  const row = db().prepare("SELECT * FROM projects WHERE path = ?").get(projectPath) as Row | undefined;
  if (!row) return null;
  return getProject(str(row, "id"));
}

export function insertProject(projectPath: string, name: string): Project {
  const id = newId("prj");
  const now = nowIso();
  db()
    .prepare("INSERT INTO projects (id, name, path, created_at, last_opened_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, name, projectPath, now, now);
  return getProject(id)!;
}

export function touchProject(id: string): void {
  db().prepare("UPDATE projects SET last_opened_at = ? WHERE id = ?").run(nowIso(), id);
}

/* ---------------------------- definitions --------------------------- */

function definitionFromRow(row: Row): Definition {
  return DefinitionSchema.parse({
    id: str(row, "id"),
    projectId: str(row, "project_id"),
    status: str(row, "status"),
    revision: num(row, "revision"),
    spec: JSON.parse(str(row, "spec_json")),
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at")
  });
}

export function getDefinition(id: string): Definition | null {
  const row = db().prepare("SELECT * FROM definitions WHERE id = ?").get(id) as Row | undefined;
  return row ? definitionFromRow(row) : null;
}

export function listDefinitions(projectId: string): Definition[] {
  const rows = db()
    .prepare("SELECT * FROM definitions WHERE project_id = ? ORDER BY updated_at DESC")
    .all(projectId) as Row[];
  return rows.map(definitionFromRow);
}

export function createDefinition(projectId: string, spec: Spec): Definition {
  const parsed = SpecSchema.parse(spec);
  const id = newId("def");
  const now = nowIso();
  const status = parsed.unresolved.length === 0 ? "ready" : "draft";
  db()
    .prepare(
      "INSERT INTO definitions (id, project_id, status, revision, spec_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(id, projectId, status, 1, JSON.stringify(parsed), now, now);
  db()
    .prepare("INSERT INTO revisions (id, definition_id, revision, spec_json, note, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(newId("rev"), id, 1, JSON.stringify(parsed), "初始定义", now);
  return getDefinition(id)!;
}

export function updateDefinitionSpec(id: string, spec: Spec, note: string): Definition {
  const parsed = SpecSchema.parse(spec);
  const current = getDefinition(id);
  if (!current) throw new Error("定义不存在");
  const revision = current.revision + 1;
  const now = nowIso();
  const status = parsed.unresolved.length === 0 ? "ready" : "draft";
  db()
    .prepare("UPDATE definitions SET spec_json = ?, revision = ?, status = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(parsed), revision, status, now, id);
  db()
    .prepare("INSERT INTO revisions (id, definition_id, revision, spec_json, note, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(newId("rev"), id, revision, JSON.stringify(parsed), note, now);
  return getDefinition(id)!;
}

export function setDefinitionStatus(id: string, status: Definition["status"]): void {
  db().prepare("UPDATE definitions SET status = ?, updated_at = ? WHERE id = ?").run(status, nowIso(), id);
}

export function listRevisions(definitionId: string): Revision[] {
  const rows = db()
    .prepare("SELECT * FROM revisions WHERE definition_id = ? ORDER BY revision DESC")
    .all(definitionId) as Row[];
  return rows.map((row) =>
    RevisionSchema.parse({
      id: str(row, "id"),
      definitionId: str(row, "definition_id"),
      revision: num(row, "revision"),
      spec: JSON.parse(str(row, "spec_json")),
      note: str(row, "note"),
      createdAt: str(row, "created_at")
    })
  );
}

export function restoreRevision(definitionId: string, revisionNumber: number): Definition {
  const row = db()
    .prepare("SELECT * FROM revisions WHERE definition_id = ? AND revision = ?")
    .get(definitionId, revisionNumber) as Row | undefined;
  if (!row) throw new Error("修订不存在");
  return updateDefinitionSpec(definitionId, JSON.parse(str(row, "spec_json")), `恢复自 r${revisionNumber}`);
}

/* ---------------------------- deployments --------------------------- */

function deploymentFromRow(row: Row): Deployment {
  return {
    id: str(row, "id"),
    definitionId: str(row, "definition_id"),
    revision: num(row, "revision"),
    platform: str(row, "platform") as Platform,
    artifactType: str(row, "artifact_type") as ArtifactType,
    relativePath: str(row, "relative_path"),
    contentHash: str(row, "content_hash"),
    previousHash: nullableStr(row, "previous_hash"),
    status: str(row, "status") as Deployment["status"],
    createdAt: str(row, "created_at"),
    undoneAt: nullableStr(row, "undone_at")
  };
}

export function getDeployment(id: string): Deployment | null {
  const row = db().prepare("SELECT * FROM deployments WHERE id = ?").get(id) as Row | undefined;
  return row ? deploymentFromRow(row) : null;
}

export function deploymentPreviousContent(id: string): string | null {
  const row = db().prepare("SELECT previous_content FROM deployments WHERE id = ?").get(id) as
    | Row
    | undefined;
  return row ? nullableStr(row, "previous_content") : null;
}

export function listDeployments(definitionId: string): Deployment[] {
  const rows = db()
    .prepare("SELECT * FROM deployments WHERE definition_id = ? ORDER BY created_at DESC")
    .all(definitionId) as Row[];
  return rows.map(deploymentFromRow);
}

export function latestDeploymentFor(
  definitionId: string,
  platform: Platform,
  relativePath: string
): (Deployment & { previousContent: string | null; backupPath: string | null }) | null {
  const row = db()
    .prepare(
      "SELECT * FROM deployments WHERE definition_id = ? AND platform = ? AND relative_path = ? AND status = 'deployed' ORDER BY created_at DESC LIMIT 1"
    )
    .get(definitionId, platform, relativePath) as Row | undefined;
  if (!row) return null;
  return {
    ...deploymentFromRow(row),
    previousContent: nullableStr(row, "previous_content"),
    backupPath: nullableStr(row, "backup_path")
  };
}

export function findManagedDeployment(
  platform: Platform,
  relativePath: string,
  projectId: string
): (Deployment & { previousContent: string | null }) | null {
  const row = db()
    .prepare(
      `SELECT d.*, d.previous_content, d.backup_path FROM deployments d
       JOIN definitions def ON def.id = d.definition_id
       WHERE d.platform = ? AND d.relative_path = ? AND d.status = 'deployed' AND def.project_id = ?
       ORDER BY d.created_at DESC LIMIT 1`
    )
    .get(platform, relativePath, projectId) as Row | undefined;
  if (!row) return null;
  return { ...deploymentFromRow(row), previousContent: nullableStr(row, "previous_content") };
}

export function insertDeployment(input: {
  definitionId: string;
  revision: number;
  platform: Platform;
  artifactType: ArtifactType;
  relativePath: string;
  contentHash: string;
  previousHash: string | null;
  previousContent: string | null;
  backupPath: string | null;
  status: Deployment["status"];
}): Deployment {
  const id = newId("dep");
  db()
    .prepare(
      `INSERT INTO deployments
       (id, definition_id, revision, platform, artifact_type, relative_path, content_hash,
        previous_hash, previous_content, backup_path, status, created_at, undone_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
    )
    .run(
      id,
      input.definitionId,
      input.revision,
      input.platform,
      input.artifactType,
      input.relativePath,
      input.contentHash,
      input.previousHash,
      input.previousContent,
      input.backupPath,
      input.status,
      nowIso()
    );
  return getDeployment(id)!;
}

export function markDeploymentUndone(id: string): void {
  db().prepare("UPDATE deployments SET status = 'undone', undone_at = ? WHERE id = ?").run(nowIso(), id);
}

export function markDeploymentPartial(id: string): void {
  db().prepare("UPDATE deployments SET status = 'partial' WHERE id = ?").run(id);
}

/* --------------------------- verifications -------------------------- */

export function insertVerification(record: Verification): Verification {
  db()
    .prepare(
      "INSERT INTO verifications (id, definition_id, platform, artifact_type, status, tier, record_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      record.id,
      record.definitionId,
      record.platform,
      record.artifactType,
      record.status,
      record.tier,
      JSON.stringify(record),
      record.startedAt
    );
  return record;
}

export function listVerifications(definitionId: string): Verification[] {
  const rows = db()
    .prepare("SELECT * FROM verifications WHERE definition_id = ? ORDER BY created_at DESC")
    .all(definitionId) as Row[];
  return rows.map((row) => VerificationSchema.parse(JSON.parse(str(row, "record_json"))));
}

export function getVerification(id: string): Verification | null {
  const row = db().prepare("SELECT * FROM verifications WHERE id = ?").get(id) as Row | undefined;
  return row ? VerificationSchema.parse(JSON.parse(str(row, "record_json"))) : null;
}

/* ----------------------------- interviews --------------------------- */

function interviewFromRow(row: Row): Interview {
  return InterviewSchema.parse({
    id: str(row, "id"),
    projectId: str(row, "project_id"),
    title: str(row, "title"),
    definitionId: nullableStr(row, "definition_id"),
    messages: JSON.parse(str(row, "messages_json")),
    draft: row.draft_json ? JSON.parse(str(row, "draft_json")) : null,
    artifactType: nullableStr(row, "artifact_type"),
    output: row.output_json ? JSON.parse(str(row, "output_json")) : null,
    backend: nullableStr(row, "backend"),
    createdAt: str(row, "created_at"),
    updatedAt: str(row, "updated_at")
  });
}

export function getInterview(id: string): Interview | null {
  const row = db().prepare("SELECT * FROM interviews WHERE id = ?").get(id) as Row | undefined;
  return row ? interviewFromRow(row) : null;
}

export function listInterviews(projectId: string): Interview[] {
  const rows = db()
    .prepare("SELECT * FROM interviews WHERE project_id = ? ORDER BY updated_at DESC LIMIT 20")
    .all(projectId) as Row[];
  return rows.map(interviewFromRow);
}

export function insertInterview(projectId: string, title: string): Interview {
  const id = newId("int");
  const now = nowIso();
  db()
    .prepare(
      "INSERT INTO interviews (id, project_id, title, definition_id, messages_json, draft_json, artifact_type, created_at, updated_at) VALUES (?, ?, ?, NULL, '[]', NULL, NULL, ?, ?)"
    )
    .run(id, projectId, title, now, now);
  return getInterview(id)!;
}

export function updateInterview(
  id: string,
  patch: {
    messages?: ChatMessage[];
    draft?: Spec | null;
    artifactType?: string | null;
    definitionId?: string | null;
    title?: string;
    output?: DesignerOutput | null;
    backend?: string | null;
  }
): Interview {
  const current = getInterview(id);
  if (!current) throw new Error("采访不存在");
  db()
    .prepare(
      "UPDATE interviews SET messages_json = ?, draft_json = ?, artifact_type = ?, definition_id = ?, title = ?, output_json = ?, backend = ?, updated_at = ? WHERE id = ?"
    )
    .run(
      JSON.stringify(patch.messages ?? current.messages),
      patch.draft === undefined ? (current.draft ? JSON.stringify(current.draft) : null) : patch.draft ? JSON.stringify(patch.draft) : null,
      patch.artifactType === undefined ? current.artifactType : patch.artifactType,
      patch.definitionId === undefined ? current.definitionId : patch.definitionId,
      patch.title ?? current.title,
      patch.output === undefined ? (current.output ? JSON.stringify(current.output) : null) : patch.output ? JSON.stringify(patch.output) : null,
      patch.backend === undefined ? current.backend : patch.backend,
      nowIso(),
      id
    );
  return getInterview(id)!;
}

/* ------------------------------ settings ---------------------------- */

export function getSettings(): Settings {
  const rows = db().prepare("SELECT key, value FROM settings").all() as Row[];
  const stored = Object.fromEntries(rows.map((row) => [str(row, "key"), str(row, "value")]));
  return SettingsSchema.parse({ ...DEFAULT_SETTINGS, ...stored });
}

export function saveSettings(settings: Settings): Settings {
  const parsed = SettingsSchema.parse(settings);
  const statement = db().prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  );
  for (const [key, value] of Object.entries(parsed)) {
    statement.run(key, String(value));
  }
  return getSettings();
}
