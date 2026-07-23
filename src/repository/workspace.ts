import { chmod, copyFile, lstat, mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { BugReportV1 } from "../inbox/report-schema.ts";
import type { GitHubGateway } from "../github/github-gateway.ts";
import type { RepositoryConfig } from "../app/config.ts";
import { SloplineError } from "../shared/errors.ts";

export interface PreparedWorkspace { path: string; commit: string; reportPath: string; reportId: string; attempt: number }
export interface RepositoryWorkspace { prepare(reportId: string, attempt: number, report: BugReportV1): Promise<PreparedWorkspace>; retainEvidence(workspace: PreparedWorkspace, paths: string[]): Promise<string[]>; dispose(workspace: PreparedWorkspace): Promise<void> }

async function run(argv: string[], cwd?: string, env?: Record<string, string>): Promise<string> {
  const proc = Bun.spawn(argv, { cwd, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/tmp", ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new SloplineError(`${argv[0]} failed (${code}): ${stderr.slice(-4_000)}`, "retryable");
  return stdout.trim();
}

export class GitRepositoryWorkspace implements RepositoryWorkspace {
  private readonly mirror: string; private readonly attemptsRoot: string;
  constructor(private readonly root: string, private readonly github: GitHubGateway, private readonly config: RepositoryConfig & { branch: string }, private readonly preparationCommands: string[]) {
    this.mirror = join(root, "mirror.git"); this.attemptsRoot = join(root, "attempts");
  }
  async prepare(reportId: string, attempt: number, report: BugReportV1): Promise<PreparedWorkspace> {
    await mkdir(this.root, { recursive: true }); await mkdir(this.attemptsRoot, { recursive: true });
    const token = await this.github.installationToken();
    const authHeader = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    const remote = `https://github.com/${this.config.owner}/${this.config.name}.git`;
    let exists = true;
    try { await stat(join(this.mirror, "HEAD")); } catch (error: any) { if (error?.code === "ENOENT") exists = false; else throw error; }
    if (exists) await run(["git", "-C", this.mirror, "-c", `http.https://github.com/.extraheader=${authHeader}`, "fetch", "--prune", "origin", `+refs/heads/${this.config.branch}:refs/heads/${this.config.branch}`]);
    else {
      await rm(this.mirror, { recursive: true, force: true });
      try { await run(["git", "-c", `http.https://github.com/.extraheader=${authHeader}`, "clone", "--bare", "--branch", this.config.branch, remote, this.mirror]); }
      catch (error) { await rm(this.mirror, { recursive: true, force: true }); throw error; }
    }
    const commit = await run(["git", "-C", this.mirror, "rev-parse", `refs/heads/${this.config.branch}`]);
    const path = resolve(this.attemptsRoot, reportId, String(attempt)); await rm(path, { recursive: true, force: true }); await mkdir(join(path, ".."), { recursive: true });
    await run(["git", "-C", this.mirror, "worktree", "prune"]); await run(["git", "-C", this.mirror, "worktree", "add", "--detach", path, commit]);
    const inputDir = join(path, ".slopline"); await mkdir(inputDir, { recursive: true }); const reportPath = join(inputDir, "report.json");
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 }); await chmod(reportPath, 0o600);
    for (const command of this.preparationCommands) await run(["bash", "-lc", command], path);
    return { path, commit, reportPath, reportId, attempt };
  }
  async dispose(workspace: PreparedWorkspace): Promise<void> {
    await run(["git", "-C", this.mirror, "worktree", "remove", "--force", workspace.path]).catch(() => rm(workspace.path, { recursive: true, force: true }));
  }
  async retainEvidence(workspace: PreparedWorkspace, paths: string[]): Promise<string[]> {
    const destinationRoot = join(this.root, "evidence", workspace.reportId, String(workspace.attempt)); const retained: string[] = []; let total = 0;
    for (const requested of paths) {
      if (isAbsolute(requested)) continue;
      const lexical = resolve(workspace.path, requested); const rel = relative(workspace.path, lexical);
      if (!rel || rel.startsWith("..") || rel === ".git" || rel.startsWith(`.git/`)) continue;
      try {
        const info = await lstat(lexical); if (!info.isFile() || info.isSymbolicLink()) continue;
        const actual = await realpath(lexical); if (!actual.startsWith(`${resolve(workspace.path)}/`)) continue;
        if (info.size > 10 * 1024 * 1024 || total + info.size > 50 * 1024 * 1024) continue;
        const destination = join(destinationRoot, rel); await mkdir(join(destination, ".."), { recursive: true }); await copyFile(actual, destination); total += info.size; retained.push(rel);
      } catch { /* Missing or unsafe agent-selected artifacts are ignored. */ }
    }
    return retained;
  }
}
