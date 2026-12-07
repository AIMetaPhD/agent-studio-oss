import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as SqliteDatabase } from "node:sqlite";
import { DATA_DIR, ensureDirs } from "./config.js";

// `node:sqlite` is resolved at runtime. Bundlers strip the `node:` prefix from
// builtin specifiers, and the bare "sqlite" specifier does not resolve.
const requireBuiltin = createRequire(import.meta.url);
const { DatabaseSync: DatabaseSyncCtor } = requireBuiltin("node:sqlite") as {
  DatabaseSync: new (path: string) => SqliteDatabase;
};

let database: SqliteDatabase | null = null;

export function db(): SqliteDatabase {
  if (database) return database;
  ensureDirs();
  database = new DatabaseSyncCtor(path.join(DATA_DIR, "agent-studio.sqlite"));
  database.exec("PRAGMA journal_mode = WAL;");
  database.exec("PRAGMA foreign_keys = ON;");
  database.exec(SCHEMA);
  // Additive migration for databases created before the designer-output columns.
  const interviewColumns = database.prepare("PRAGMA table_info(interviews)").all() as Array<{ name: string }>;
  if (!interviewColumns.some((column) => column.name === "output_json")) {
    database.exec("ALTER TABLE interviews ADD COLUMN output_json TEXT;");
  }
  if (!interviewColumns.some((column) => column.name === "backend")) {
    database.exec("ALTER TABLE interviews ADD COLUMN backend TEXT;");
  }
  return database;
}

export function closeDb(): void {
  database?.close();
  database = null;
}

export function resetDbForTests(): void {
  closeDb();
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_opened_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS definitions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  spec_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_definitions_project ON definitions(project_id);

CREATE TABLE IF NOT EXISTS revisions (
  id TEXT PRIMARY KEY,
  definition_id TEXT NOT NULL REFERENCES definitions(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  spec_json TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(definition_id, revision)
);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  definition_id TEXT NOT NULL REFERENCES definitions(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  platform TEXT NOT NULL,
  artifact_type TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  previous_hash TEXT,
  previous_content TEXT,
  backup_path TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  undone_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_deployments_def ON deployments(definition_id);

CREATE TABLE IF NOT EXISTS verifications (
  id TEXT PRIMARY KEY,
  definition_id TEXT NOT NULL REFERENCES definitions(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  artifact_type TEXT NOT NULL,
  status TEXT NOT NULL,
  tier TEXT NOT NULL,
  record_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verifications_def ON verifications(definition_id);

CREATE TABLE IF NOT EXISTS interviews (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  definition_id TEXT,
  messages_json TEXT NOT NULL,
  draft_json TEXT,
  artifact_type TEXT,
  output_json TEXT,
  backend TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_interviews_project ON interviews(project_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function tableCount(): number {
  const row = db().prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number };
  return row.n;
}

export function dataDir(): string {
  return DATA_DIR;
}

export function fileExists(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
