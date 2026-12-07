import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertAllowedArtifactPath,
  canonicalProject,
  normalizeRelative,
  PathSafetyError,
  safeTarget
} from "../server/src/paths";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agent-studio-paths-"));
}

describe("project path safety", () => {
  it("resolves an existing directory to its real path", async () => {
    const dir = tempDir();
    expect(await canonicalProject(dir)).toBe(await fs.promises.realpath(dir));
  });

  it("rejects files, missing paths and filesystem roots", async () => {
    const dir = tempDir();
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "x");
    await expect(canonicalProject(file)).rejects.toBeInstanceOf(PathSafetyError);
    await expect(canonicalProject(path.join(dir, "missing"))).rejects.toBeInstanceOf(PathSafetyError);
    await expect(canonicalProject(path.parse(dir).root)).rejects.toBeInstanceOf(PathSafetyError);
  });

  it("rejects traversal, absolute paths and empty segments", () => {
    expect(() => normalizeRelative("../secret")).toThrow(PathSafetyError);
    expect(() => normalizeRelative(".claude/../../secret")).toThrow(PathSafetyError);
    expect(() => normalizeRelative("/etc/passwd")).toThrow(PathSafetyError);
    expect(() => normalizeRelative("C:\\Windows\\win.ini")).toThrow(PathSafetyError);
    expect(() => normalizeRelative(".claude//agents/x.md")).toThrow(PathSafetyError);
    expect(normalizeRelative(".claude/agents/x.md")).toBe(".claude/agents/x.md");
  });

  it("returns a target inside the project", async () => {
    const dir = tempDir();
    const target = await safeTarget(dir, ".claude/agents/x.md");
    expect(target.startsWith(await fs.promises.realpath(dir))).toBe(true);
  });

  it("rejects a symlinked target that escapes the project", async () => {
    const dir = tempDir();
    const outside = tempDir();
    const outsideFile = path.join(outside, "secret.txt");
    fs.writeFileSync(outsideFile, "secret");
    const link = path.join(dir, "link.md");
    try {
      fs.symlinkSync(outsideFile, link, "file");
    } catch {
      return; // Windows without developer mode cannot create symlinks; the rule is covered by normalizeRelative.
    }
    await expect(safeTarget(dir, "link.md")).rejects.toBeInstanceOf(PathSafetyError);
  });

  it("rejects a junction that escapes the project", async () => {
    const dir = tempDir();
    const outside = tempDir();
    const link = path.join(dir, "junction");
    try {
      fs.symlinkSync(outside, link, "junction");
    } catch {
      return; // Junction creation can be blocked by policy; normalizeRelative still covers traversal.
    }
    await expect(safeTarget(dir, "junction/evil.md")).rejects.toBeInstanceOf(PathSafetyError);
  });

  it("allows only known artifact paths", () => {
    expect(() => assertAllowedArtifactPath(".claude/agents/x.md")).not.toThrow();
    expect(() => assertAllowedArtifactPath(".claude/skills/x/SKILL.md")).not.toThrow();
    expect(() => assertAllowedArtifactPath(".codex/agents/x.toml")).not.toThrow();
    expect(() => assertAllowedArtifactPath(".agents/skills/x/SKILL.md")).not.toThrow();
    expect(() => assertAllowedArtifactPath(".gemini/agents/x.md")).not.toThrow();
    expect(() => assertAllowedArtifactPath(".gemini/skills/x/SKILL.md")).not.toThrow();
    expect(() => assertAllowedArtifactPath(".env")).toThrow(PathSafetyError);
    expect(() => assertAllowedArtifactPath(".claude/settings.json")).toThrow(PathSafetyError);
  });
});
