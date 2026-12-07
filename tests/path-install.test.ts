import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveInstallRoot } from "../server/src/config";

describe("install path resolution", () => {
  it("resolves normal path", () => {
    const root = resolveInstallRoot("file:///C:/home/user/project/server/src/config.ts");
    expect(path.basename(root)).toBe("project");
  });

  it("resolves path with spaces", () => {
    const root = resolveInstallRoot("file:///C:/home/user/my%20project/server/src/config.ts");
    expect(path.basename(root)).toBe("my project");
  });

  it("resolves path with Chinese characters", () => {
    const root = resolveInstallRoot("file:///C:/home/user/%E4%B8%AD%E6%96%87%E8%B7%AF%E5%BE%84/server/src/config.ts");
    expect(path.basename(root)).toBe("中文路径");
  });

  it("resolves path with mixed spaces and Chinese", () => {
    const root = resolveInstallRoot("file:///C:/home/user/%E4%B8%AD%E6%96%87%20%E8%B7%AF%E5%BE%84/server/src/config.ts");
    expect(path.basename(root)).toBe("中文 路径");
  });
});

describe("agent-studio config ROOT", () => {
  it("matches the repository root when imported from src", async () => {
    const { ROOT } = await import("../server/src/config");
    const expected = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    expect(ROOT).toBe(expected);
  });
});