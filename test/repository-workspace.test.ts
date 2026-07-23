import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubGateway, IssueDetail, IssueSummary, PublishedIssue } from "../src/github/github-gateway.ts";
import { GitRepositoryWorkspace } from "../src/repository/workspace.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

class FakeGitHub implements GitHubGateway {
  async installationToken() { return "token"; }
  async validateAccess() {}
  async searchIssues(): Promise<IssueSummary[]> { return []; }
  async getIssue(): Promise<IssueDetail | null> { return null; }
  async findByMarker(): Promise<PublishedIssue | null> { return null; }
  async createIssue(): Promise<PublishedIssue> { throw new Error("not used"); }
}

async function git(args: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) throw new Error(`git ${args[0]} failed: ${stderr}`);
  return stdout.trim();
}

test("removes a detached worktree when workspace setup fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-workspace-failure-")); roots.push(root);
  const home = join(root, "home"); const source = join(root, "source"); await mkdir(home); await mkdir(source);
  await git(["init", "--initial-branch=main"], source); await writeFile(join(source, "README.md"), "# fixture\n"); await git(["add", "README.md"], source);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], source);
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${source}"]\n\tinsteadOf = https://github.com/example/source.git\n`);
  const workspaceRoot = join(root, "investigations/project"); const reportId = "00000000-0000-4000-8000-000000000001";
  const workspace = new GitRepositoryWorkspace(workspaceRoot, new FakeGitHub(), {
    owner: "example", name: "source", installationId: 1, branch: "main",
  }, ["exit 9"]);
  const originalHome = process.env.HOME; process.env.HOME = home;
  let selectedCommit = "";
  try {
    await expect(workspace.withPreparedWorkspace(reportId, 1, { schema: "slopline.report.v1", summary: "Broken", description: "Details" },
      (commit) => { selectedCommit = commit; }, async () => undefined)).rejects.toThrow("bash failed");
  } finally {
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }
  const attemptPath = join(workspaceRoot, "attempts", reportId, "1");
  expect(selectedCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(await Bun.file(join(attemptPath, "README.md")).exists()).toBeFalse();
  expect(await git(["worktree", "list", "--porcelain"], join(workspaceRoot, "mirror.git"))).not.toContain(attemptPath);
});
