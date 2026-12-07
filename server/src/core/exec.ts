import type { ChildProcess } from "node:child_process";
import spawn from "cross-spawn";

export type RunOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxOutput?: number;
  /** Written to stdin and closed. Windows cmd shims truncate multiline argv, so prompts go here. */
  input?: string;
};

export type RunResult = {
  command: string;
  args: string[];
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  spawnError: string | null;
};

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true
    }).on("error", () => {
      child.kill("SIGKILL");
    });
  } else {
    try {
      child.kill("SIGTERM");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxOutput = options.maxOutput ?? 2_000_000;
  const safeArgs = args.map((arg) => arg.replace(/\r?\n/g, " "));

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError: string | null = null;
    let settled = false;

    const child = spawn(command, safeArgs, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env } as NodeJS.ProcessEnv,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false
    });

    if (options.input !== undefined) {
      child.stdin?.on("error", () => {
        // A CLI may exit before consuming stdin; that is reported by the exit code.
      });
      child.stdin?.end(options.input);
    }

    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        command,
        args,
        exitCode,
        signal,
        stdout: stdout.slice(0, maxOutput),
        stderr: stderr.slice(0, maxOutput),
        durationMs: Date.now() - started,
        timedOut,
        spawnError
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      setTimeout(() => finish(null, "SIGKILL"), 2000);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxOutput) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < maxOutput) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      spawnError = error.message;
      finish(null, null);
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });
  });
}

export async function commandVersion(command: string): Promise<string | null> {
  const result = await run(command, ["--version"], { timeoutMs: 20_000, maxOutput: 20_000 });
  if (result.spawnError || result.exitCode !== 0) return null;
  const line = `${result.stdout}\n${result.stderr}`.trim().split(/\r?\n/)[0] ?? "";
  return line.trim() || null;
}
