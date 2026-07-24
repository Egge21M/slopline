import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubGateway, IssueDetail, IssueSummary, PublishedIssue } from "../src/github/github-gateway.ts";
import { GitRepositoryWorkspace } from "../src/repository/workspace.ts";
import { git } from "./support/git.ts";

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

test("keeps Accepted Reports out of worktrees and cleans up after Investigation failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-workspace-failure-")); roots.push(root);
  const home = join(root, "home"); const source = join(root, "source"); await mkdir(home); await mkdir(source);
  await git(["init", "--initial-branch=main"], source); await writeFile(join(source, "README.md"), "# fixture\n"); await git(["add", "README.md"], source);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], source);
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${source}"]\n\tinsteadOf = https://github.com/example/source.git\n`);
  const workspaceRoot = join(root, "investigations/project"); const reportId = "00000000-0000-4000-8000-000000000001";
  const workspace = new GitRepositoryWorkspace(workspaceRoot, new FakeGitHub(), {
    owner: "example", name: "source", installationId: 1, branch: "main",
  });
  const originalHome = process.env.HOME; process.env.HOME = home;
  let selectedCommit = "";
  try {
    await expect(workspace.withPreparedWorkspace(reportId, 1, (commit) => { selectedCommit = commit; }, async (prepared) => {
      expect(await Bun.file(join(prepared.path, ".slopline/report.json")).exists()).toBeFalse();
      throw new Error("Investigation failed");
    })).rejects.toThrow("Investigation failed");
  } finally {
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }
  const attemptPath = join(workspaceRoot, "attempts", reportId, "1");
  expect(selectedCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(await Bun.file(join(attemptPath, "README.md")).exists()).toBeFalse();
  expect(await git(["worktree", "list", "--porcelain"], join(workspaceRoot, "mirror.git"))).not.toContain(attemptPath);
});
