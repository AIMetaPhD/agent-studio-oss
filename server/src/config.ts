import fs from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";

export function resolveInstallRoot(moduleUrl: string): string {
  // fileURLToPath handles spaces, non-ASCII, and Windows drive letters.
  const here = path.dirname(fileURLToPath(moduleUrl));
  // server/src -> project root, server/dist -> project root
  return path.resolve(here, "..", "..");
}

function findRoot(): string {
  return resolveInstallRoot(import.meta.url);
}

export const ROOT = findRoot();

export const APP_VERSION = "0.1.0";

const localAppData =
  process.env.LOCALAPPDATA ??
  (process.platform === "win32"
    ? path.join(os.homedir(), "AppData", "Local")
    : path.join(os.homedir(), ".local", "share"));

export const DATA_DIR = path.resolve(
  process.env.AGENT_STUDIO_DATA_DIR ?? path.join(localAppData, "AgentStudio")
);

export const WEB_DIST = path.join(ROOT, "web", "dist");

export const HOST = "127.0.0.1";
export const PORT = Number(process.env.AGENT_STUDIO_PORT ?? 4317);

export const DEV_ORIGINS = new Set([
  "http://127.0.0.1:5173",
  "http://localhost:5173",
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`
]);

export function ensureDirs(): void {
  for (const dir of [
    DATA_DIR,
    path.join(DATA_DIR, "backups"),
    path.join(DATA_DIR, "evidence"),
    path.join(DATA_DIR, "work"),
    path.join(DATA_DIR, "work", "designer")
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
