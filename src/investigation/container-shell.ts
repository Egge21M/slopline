import { mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";

export interface ShellExecutionOptions {
  command: string;
  workspace: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}

export interface ShellExecutionResult {
  code: number;
  output: string;
  truncated: boolean;
  timedOut: boolean;
}

export async function executeContainerShell(options: ShellExecutionOptions): Promise<ShellExecutionResult> {
  const shellHome = `${options.workspace}/.slopline/home`; const shellTmp = `${options.workspace}/.slopline/tmp`;
  await mkdir(shellHome, { recursive: true }); await mkdir(shellTmp, { recursive: true });
  const allowedEnv = ["PATH", "LANG", "LC_ALL", "TERM"];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => allowedEnv.includes(key) && value !== undefined)) as Record<string, string>;
  env.HOME = shellHome; env.TMPDIR = shellTmp; env.CI = "1";

  const proc = spawn("bash", ["-lc", options.command], { cwd: options.workspace, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = ""; let stderr = ""; let truncated = false; let timedOut = false;
  const halfLimit = Math.max(1, Math.floor(options.maxOutputBytes / 2));
  const append = (current: string, chunk: string) => {
    const combined = current + chunk;
    if (Buffer.byteLength(combined) <= halfLimit) return combined;
    truncated = true; return Buffer.from(combined).subarray(-halfLimit).toString();
  };
  proc.stdout.setEncoding("utf8").on("data", (chunk) => { stdout = append(stdout, chunk); });
  proc.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = append(stderr, chunk); });

  const killTree = () => {
    if (proc.pid) try { process.kill(-proc.pid, "SIGKILL"); } catch { proc.kill("SIGKILL"); }
  };
  const abort = () => killTree(); options.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; killTree(); }, options.timeoutMs);
  try {
    const code = await new Promise<number>((resolve, reject) => { proc.once("error", reject); proc.once("close", (value) => resolve(value ?? 1)); });
    const output = `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`;
    const clipped = truncated || Buffer.byteLength(output) > options.maxOutputBytes ? `${Buffer.from(output).subarray(-options.maxOutputBytes).toString()}\n[output truncated]` : output;
    return { code, output: clipped, truncated, timedOut };
  } finally { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); }
}
