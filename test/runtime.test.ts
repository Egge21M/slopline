import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigFile, type RepositoryConfig } from "../src/app/config.ts";
import { createRuntime } from "../src/app/runtime.ts";
import type {
  GitHubGateway, GitHubRuntime, IssueDetail, IssueSummary, PublishedIssue, RepositoryRequirements,
} from "../src/github/github-gateway.ts";
import type { Investigator } from "../src/investigation/pi-investigator.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

function yaml(projects: string): string {
  return `schema: slopline.config.v1
inbox:
  privateKey: ${"ab".repeat(32)}
  relays: [wss://relay.example]
github:
  appId: 7
  privateKey: fake-private-key
pi:
  provider: fake
  model: deterministic
  reasoning: high
  fastMode: false
  executable: /usr/bin/false
  timeoutMs: 1000
  credentials:
    FAKE_API_KEY: embedded-test-credential
queue:
  leaseMs: 60000
  pollMs: 10
  maxAttempts: 3
  backoffBaseMs: 100
  backoffMaxMs: 1000
rateLimits:
  maxReportBytes: 10000
  senderPerHour: 100
  globalPerHour: 1000
storage:
  databasePath: data/slopline.sqlite
  investigationRoot: data/investigations
logging:
  level: error
projects:
${projects}`;
}

class FakeRepositoryGateway implements GitHubGateway {
  async installationToken() { return "token"; }
  async validateAccess() {}
  async searchIssues(): Promise<IssueSummary[]> { return []; }
  async getIssue(): Promise<IssueDetail | null> { return null; }
  async findByMarker(): Promise<PublishedIssue | null> { return null; }
  async createIssue(): Promise<PublishedIssue> { return { number: 1, url: "https://example.test/issues/1" }; }
}

class FakeGitHub implements GitHubRuntime {
  validations: Array<{ repository: RepositoryConfig; requirements: RepositoryRequirements }> = [];
  async validateRepository(repository: RepositoryConfig, requirements: RepositoryRequirements) {
    this.validations.push({ repository, requirements });
    return { defaultBranch: `default-${repository.name}` };
  }
  forRepository(): GitHubGateway { return new FakeRepositoryGateway(); }
}

class FailingGitHub extends FakeGitHub {
  constructor(private readonly failingName: string, private readonly reason = `cannot validate ${failingName}`) { super(); }
  override async validateRepository(repository: RepositoryConfig, requirements: RepositoryRequirements) {
    const result = await super.validateRepository(repository, requirements);
    if (repository.name === this.failingName) throw new Error(this.reason);
    return result;
  }
}

const fakePi: Investigator = { investigate: async () => { throw new Error("not called during startup"); } };

test("boots every Project before exposing the deep runtime interface", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-runtime-")); roots.push(root);
  const path = join(root, "slopline.yaml");
  await writeFile(path, yaml(`  - id: split-app
    intakeSecrets: ["${"01".repeat(32)}"]
    source:
      owner: example
      name: public-source
      installationId: 11
    issues:
      owner: example
      name: private-issues
      installationId: 12
  - id: unified-app
    intakeSecrets: ["${"02".repeat(32)}"]
    source:
      owner: example
      name: unified
      installationId: 13
      branch: trunk
`));
  const github = new FakeGitHub();

  const runtime = await createRuntime(await loadConfigFile(path), { github, investigator: fakePi, piVersion: "test" });
  try {
    expect(github.validations).toEqual([
      { repository: { owner: "example", name: "public-source", installationId: 11 }, requirements: { contents: "read" } },
      { repository: { owner: "example", name: "private-issues", installationId: 12 }, requirements: { issues: "write" } },
      { repository: { owner: "example", name: "unified", installationId: 13, branch: "trunk" }, requirements: { contents: "read", issues: "write" } },
    ]);
    expect(runtime.projects.map((project) => ({ id: project.id, sourceBranch: project.source.branch, issueName: project.issues.name }))).toEqual([
      { id: "split-app", sourceBranch: "default-public-source", issueName: "private-issues" },
      { id: "unified-app", sourceBranch: "trunk", issueName: "unified" },
    ]);
    expect(typeof runtime.acceptVerifiedMessage).toBe("function");
    expect(typeof runtime.processNextReport).toBe("function");
    expect(await runtime.processNextReport()).toEqual({ status: "idle" });
    expect(await Bun.file(join(root, "data/investigations")).exists()).toBeFalse();
  } finally {
    runtime.close();
  }
});

test("rejects repository rebinding but permits branch and installation changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-bindings-")); roots.push(root);
  const path = join(root, "slopline.yaml");
  const project = (sourceName: string, sourceInstallationId: number, branch: string, issueName = "issues", issueInstallationId = 12) => `  - id: stable-app
    intakeSecrets: ["${"01".repeat(32)}"]
    source:
      owner: example
      name: ${sourceName}
      installationId: ${sourceInstallationId}
      branch: ${branch}
    issues:
      owner: example
      name: ${issueName}
      installationId: ${issueInstallationId}
`;
  await writeFile(path, yaml(project("source", 11, "main")));
  (await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" })).close();

  await writeFile(path, yaml(project("replacement", 11, "main")));
  await expect(createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" }))
    .rejects.toThrow("Project stable-app Source Repository binding changed from example/source to example/replacement");

  await writeFile(path, yaml(project("source", 11, "main", "replacement-issues")));
  await expect(createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" }))
    .rejects.toThrow("Project stable-app Issue Repository binding changed from example/issues to example/replacement-issues");

  await writeFile(path, yaml(project("source", 99, "release", "issues", 100)));
  const restarted = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
  expect(restarted.projects[0]?.source).toMatchObject({ owner: "example", name: "source", installationId: 99, branch: "release" });
  expect(restarted.projects[0]?.issues).toMatchObject({ owner: "example", name: "issues", installationId: 100 });
  restarted.close();
});

test("aborts startup without persisting a partial Project catalog", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-atomic-startup-")); roots.push(root);
  const path = join(root, "slopline.yaml");
  const projects = (first: string, second: string) => `  - id: first-app
    intakeSecrets: ["${"01".repeat(32)}"]
    source:
      owner: example
      name: ${first}
      installationId: 11
  - id: second-app
    intakeSecrets: ["${"02".repeat(32)}"]
    source:
      owner: example
      name: ${second}
      installationId: 12
`;
  await writeFile(path, yaml(projects("first-source", "unavailable-source")));
  await expect(createRuntime(await loadConfigFile(path), {
    github: new FailingGitHub("unavailable-source"), investigator: fakePi, piVersion: "test",
  })).rejects.toThrow("cannot validate unavailable-source");

  await writeFile(path, yaml(projects("replacement-first", "replacement-second")));
  const recovered = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
  expect(recovered.projects.map((project) => project.source.name)).toEqual(["replacement-first", "replacement-second"]);
  recovered.close();
});

for (const scenario of [
  { name: "an inaccessible Issue Repository", repository: "second-issues", reason: "issue repository inaccessible" },
  { name: "missing Source Repository contents permission", repository: "second-source", reason: "contents permission missing" },
  { name: "missing Issue Repository write permission", repository: "second-issues", reason: "issues permission missing" },
  { name: "a nonexistent explicit Source branch", repository: "second-source", reason: "explicit branch missing", branch: "missing" },
  { name: "a nonexistent resolved Source branch", repository: "second-source", reason: "resolved branch missing" },
]) {
  test(`aborts all Projects for ${scenario.name}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "slopline-startup-matrix-")); roots.push(root);
    const path = join(root, "slopline.yaml");
    const projects = (firstSource: string, secondSource: string, secondIssues: string) => `  - id: first-app
    intakeSecrets: ["${"01".repeat(32)}"]
    source:
      owner: example
      name: ${firstSource}
      installationId: 11
  - id: second-app
    intakeSecrets: ["${"02".repeat(32)}"]
    source:
      owner: example
      name: ${secondSource}
      installationId: 12${scenario.branch ? `\n      branch: ${scenario.branch}` : ""}
    issues:
      owner: example
      name: ${secondIssues}
      installationId: 13
`;
    await writeFile(path, yaml(projects("first-source", "second-source", "second-issues")));
    await expect(createRuntime(await loadConfigFile(path), {
      github: new FailingGitHub(scenario.repository, scenario.reason), investigator: fakePi, piVersion: "test",
    })).rejects.toThrow(scenario.reason);

    await writeFile(path, yaml(projects("replacement-first", "replacement-second", "replacement-issues")));
    const recovered = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
    expect(recovered.projects.map((project) => project.source.name)).toEqual(["replacement-first", "replacement-second"]);
    recovered.close();
  });
}
