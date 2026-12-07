import fs from "node:fs";
import path from "node:path";

export class PathSafetyError extends Error {}

export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function canonicalProject(input: string): Promise<string> {
  if (!input || input.includes("\0")) {
    throw new PathSafetyError("项目路径为空或包含非法字符");
  }
  const absolute = path.resolve(input.trim().replace(/^"|"$/g, ""));
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absolute);
  } catch {
    throw new PathSafetyError(`项目目录不存在：${absolute}`);
  }
  if (!stat.isDirectory()) {
    throw new PathSafetyError(`不是目录：${absolute}`);
  }
  const real = await fs.promises.realpath(absolute);
  if (real === path.parse(real).root) {
    throw new PathSafetyError("不能把磁盘根目录作为项目");
  }
  return real;
}

export function normalizeRelative(relative: string): string {
  const forward = relative.replace(/\\/g, "/");
  if (!forward || forward.startsWith("/") || /^[A-Za-z]:/.test(forward)) {
    throw new PathSafetyError("目标路径必须是项目内的相对路径");
  }
  const parts = forward.split("/");
  if (parts.some((part) => part === ".." || part === "" || part === ".")) {
    throw new PathSafetyError("目标路径包含非法片段");
  }
  if (forward.includes("\0")) {
    throw new PathSafetyError("目标路径包含非法字符");
  }
  return parts.join("/");
}

/**
 * Resolve a project-relative path without allowing symlink/junction escape.
 * The nearest existing ancestor must realpath inside the project.
 */
export async function safeTarget(projectReal: string, relative: string): Promise<string> {
  const clean = normalizeRelative(relative);
  // Windows may hand back an 8.3 short path or a Unicode long path for the same
  // directory. Canonicalize both sides before any containment comparison.
  const root = await fs.promises.realpath(projectReal);
  const target = path.resolve(root, clean);
  if (!isInside(target, root)) {
    throw new PathSafetyError("目标路径逃逸项目目录");
  }

  let cursor = target;
  for (;;) {
    try {
      const stat = await fs.promises.lstat(cursor);
      if (stat.isSymbolicLink()) {
        throw new PathSafetyError(`拒绝写入符号链接：${path.relative(root, cursor)}`);
      }
      const realAncestor = await fs.promises.realpath(cursor);
      if (!isInside(realAncestor, root)) {
        throw new PathSafetyError("目标路径的真实位置在项目之外");
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        throw new PathSafetyError("无法解析目标路径");
      }
      cursor = parent;
    }
  }
  return target;
}

export function assertAllowedArtifactPath(relative: string): void {
  const allowed = [
    /^\.claude\/agents\/[^/]+\.md$/,
    /^\.claude\/skills\/[^/]+\/SKILL\.md$/,
    /^\.codex\/agents\/[^/]+\.toml$/,
    /^\.agents\/skills\/[^/]+\/SKILL\.md$/,
    /^\.gemini\/agents\/[^/]+\.md$/,
    /^\.gemini\/skills\/[^/]+\/SKILL\.md$/
  ];
  if (!allowed.some((pattern) => pattern.test(relative))) {
    throw new PathSafetyError(`不在允许的部署路径内：${relative}`);
  }
}
