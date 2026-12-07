import {
  PLATFORMS,
  type Platform,
  type PlatformStatus
} from "../../../shared/contracts.js";
import { commandVersion, run } from "./exec.js";
import { capabilitiesFor } from "./platforms.js";
import { nowIso } from "../util.js";

type CacheEntry = { at: number; status: PlatformStatus };
const cache = new Map<Platform, CacheEntry>();
const TTL_MS = 60_000;

const CLI: Record<Platform, string> = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini"
};

async function probe(platform: Platform): Promise<PlatformStatus> {
  const version = await commandVersion(CLI[platform]);
  if (!version) {
    return {
      platform,
      installed: false,
      version: null,
      auth: "missing",
      authDetail: `未找到可执行的 ${CLI[platform]} 命令。`,
      checkedAt: nowIso(),
      capabilities: capabilitiesFor(platform)
    };
  }

  let auth: PlatformStatus["auth"] = "unknown";
  let authDetail = "尚未探测；运行验证任务时会给出真实结果。";

  if (platform === "codex") {
    const result = await run("codex", ["login", "status"], { timeoutMs: 20_000, maxOutput: 20_000 });
    const text = `${result.stdout}\n${result.stderr}`;
    if (/logged in/i.test(text)) {
      auth = "ok";
      authDetail = text.trim().split(/\r?\n/)[0] ?? "已登录";
    } else if (result.exitCode !== 0) {
      auth = "missing";
      authDetail = text.trim().slice(0, 300) || "未登录";
    }
  }

  return {
    platform,
    installed: true,
    version,
    auth,
    authDetail,
    checkedAt: nowIso(),
    capabilities: capabilitiesFor(platform)
  };
}

export async function detectPlatforms(force = false): Promise<PlatformStatus[]> {
  const now = Date.now();
  const results: PlatformStatus[] = [];
  for (const platform of PLATFORMS) {
    const cached = cache.get(platform);
    if (!force && cached && now - cached.at < TTL_MS) {
      results.push(cached.status);
      continue;
    }
    const status = await probe(platform);
    cache.set(platform, { at: now, status });
    results.push(status);
  }
  return results;
}

export async function detectPlatform(platform: Platform, force = false): Promise<PlatformStatus> {
  const all = await detectPlatforms(force);
  const found = all.find((item) => item.platform === platform);
  if (!found) throw new Error(`未知平台 ${platform}`);
  return found;
}

export async function probeAuth(platform: Platform): Promise<PlatformStatus> {
  const base = await detectPlatform(platform, true);
  if (!base.installed) return base;

  const result = await run(
    CLI[platform],
    platform === "claude"
      ? ["-p", "--output-format", "json", "Reply with the single word OK."]
      : platform === "gemini"
        ? ["-p", "Reply with the single word OK.", "--skip-trust", "--output-format", "json"]
        : ["login", "status"],
    { timeoutMs: 90_000, maxOutput: 60_000 }
  );

  const text = `${result.stdout}\n${result.stderr}`;
  let auth: PlatformStatus["auth"] = "unknown";
  let detail = text.trim().slice(0, 400);
  if (/not logged in|please run \/login|authentication_failed|failed to authenticate|oauth session expired/i.test(text)) {
    auth = "missing";
  } else if (/ineligibletier|no longer supported|migrate to|unauthorized|forbidden/i.test(text)) {
    auth = "blocked";
  } else if (result.exitCode === 0) {
    auth = "ok";
    detail = `探测成功（${platform} 非交互调用可用）。`;
  } else if (result.spawnError) {
    auth = "missing";
    detail = result.spawnError;
  } else {
    auth = "blocked";
  }

  const status: PlatformStatus = { ...base, auth, authDetail: detail, checkedAt: nowIso() };
  cache.set(platform, { at: Date.now(), status });
  return status;
}

export function clearPlatformCache(): void {
  cache.clear();
}
