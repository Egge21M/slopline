import { mkdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { GitHubGateway } from "../github/github-gateway.ts";
import type { RepositoryConfig } from "../app/config.ts";
import { SloplineError } from "../shared/errors.ts";

export interface PreparedWorkspace { path: string; commit: string; reportId: string; attempt: number }
export interface RepositoryWorkspace {
  withPreparedWorkspace<T>(reportId: string, attempt: number, onCommitSelected: (commit: string) => void | Promise<void>,
    operation: (workspace: PreparedWorkspace) => Promise<T>): Promise<T>;
}
export interface ProjectRepositoryResources {
  projectId: string;
  source: Pick<RepositoryConfig, "owner" | "name">;
  issues: Pick<RepositoryConfig, "owner" | "name">;
  issueGateway: GitHubGateway;
  workspace: RepositoryWorkspace;
}

export class ProjectRepositoryCatalog {
  private readonly byProject: Map<string, ProjectRepositoryResources>;
  constructor(resources: ProjectRepositoryResources[]) { this.byProject = new Map(resources.map((entry) => [entry.projectId, entry])); }
  forProject(projectId: string): ProjectRepositoryResources {
    const workspace = this.byProject.get(projectId);
    if (!workspace) throw new SloplineError(`No Source Repository workspace configured for Project ${projectId}`, "terminal");
    return workspace;
  }
}

async function run(argv: string[], cwd?: string, env?: Record<string, string>): Promise<string> {
  const proc = Bun.spawn(argv, { cwd, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/tmp", ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new SloplineError(`${argv[0]} failed (${code}): ${stderr.slice(-4_000)}`, "retryable");
  return stdout.trim();
}

export class GitRepositoryWorkspace implements RepositoryWorkspace {
  private readonly mirror: string; private readonly attemptsRoot: string;
  constructor(private readonly root: string, private readonly github: GitHubGateway, private readonly config: RepositoryConfig & { branch: string }) {
    this.mirror = join(root, "mirror.git"); this.attemptsRoot = join(root, "attempts");
  }
  async withPreparedWorkspace<T>(reportId: string, attempt: number, onCommitSelected: (commit: string) => void | Promise<void>,
    operation: (workspace: PreparedWorkspace) => Promise<T>): Promise<T> {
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
    await onCommitSelected(commit);
    const path = resolve(this.attemptsRoot, reportId, String(attempt)); await rm(path, { recursive: true, force: true }); await mkdir(join(path, ".."), { recursive: true });
    const prepared = { path, commit, reportId, attempt };
    try {
      await run(["git", "-C", this.mirror, "worktree", "prune"]); await run(["git", "-C", this.mirror, "worktree", "add", "--detach", path, commit]);
      return await operation(prepared);
    } finally { await this.dispose(prepared); }
  }
  private async dispose(workspace: PreparedWorkspace): Promise<void> {
    await run(["git", "-C", this.mirror, "worktree", "remove", "--force", workspace.path]).catch(() => rm(workspace.path, { recursive: true, force: true }));
    await run(["git", "-C", this.mirror, "worktree", "prune"]).catch(() => {});
  }
}
