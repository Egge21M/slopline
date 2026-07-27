import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigFile, type RepositoryConfig } from "../src/app/config.ts";
import { createRuntime } from "../src/app/runtime.ts";
import type { BuzzNotification, BuzzNotifier } from "../src/buzz/notifier.ts";
import type {
  GitHubGateway, GitHubRuntime, IssueDetail, IssueSummary, PublishedIssue, RepositoryRequirements,
} from "../src/github/github-gateway.ts";
import type { Investigator } from "../src/investigation/pi-investigator.ts";
import { git } from "./support/git.ts";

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
  createdBodies: string[] = [];
  existing: PublishedIssue | null = null;
  issue: IssueDetail | null = null;
  createTimeoutOnce = false;
  async installationToken() { return "token"; }
  async validateAccess() {}
  async searchIssues(): Promise<IssueSummary[]> { return []; }
  async getIssue(number: number): Promise<IssueDetail | null> { return this.issue?.number === number ? this.issue : null; }
  async findByMarker(): Promise<PublishedIssue | null> { return this.existing; }
  async createIssue(_title: string, body: string): Promise<PublishedIssue> {
    this.createdBodies.push(body);
    const published = { number: this.createdBodies.length, url: `https://example.test/issues/${this.createdBodies.length}` };
    if (this.createTimeoutOnce) { this.createTimeoutOnce = false; this.existing = published; throw new Error("GitHub create timed out after accepting the issue"); }
    return published;
  }
}

class FakeGitHub implements GitHubRuntime {
  validations: Array<{ repository: RepositoryConfig; requirements: RepositoryRequirements }> = [];
  readonly gateway = new FakeRepositoryGateway();
  async validateRepository(repository: RepositoryConfig, requirements: RepositoryRequirements) {
    this.validations.push({ repository, requirements });
    return { defaultBranch: `default-${repository.name}` };
  }
  forRepository(): GitHubGateway { return this.gateway; }
}

type RecordedGitHubOperation = {
  repository: RepositoryConfig;
  operation: "installationToken" | "searchIssues" | "getIssue" | "findByMarker" | "createIssue";
  detail?: unknown;
};

class RecordingRepositoryGateway implements GitHubGateway {
  existing: PublishedIssue | null = null;
  createTimeoutOnce = false;
  constructor(readonly repository: RepositoryConfig, private readonly operations: RecordedGitHubOperation[]) {}
  async installationToken() {
    this.operations.push({ repository: this.repository, operation: "installationToken" });
    return `token-${this.repository.installationId}`;
  }
  async validateAccess() {}
  async searchIssues(query: string): Promise<IssueSummary[]> {
    this.operations.push({ repository: this.repository, operation: "searchIssues", detail: query });
    return [{ number: 17, title: "Existing crash", state: "open", labels: [], url: "https://example.test/issues/17" }];
  }
  async getIssue(number: number): Promise<IssueDetail | null> {
    this.operations.push({ repository: this.repository, operation: "getIssue", detail: number });
    return number === 17
      ? { number, title: "Existing crash", state: "open", labels: [], url: "https://example.test/issues/17", body: "Same failure", comments: [] }
      : null;
  }
  async findByMarker(marker: string): Promise<PublishedIssue | null> {
    this.operations.push({ repository: this.repository, operation: "findByMarker", detail: marker });
    return this.existing;
  }
  async createIssue(_title: string, body: string, labels: string[]): Promise<PublishedIssue> {
    this.operations.push({ repository: this.repository, operation: "createIssue", detail: { body, labels } });
    const published = { number: 41, url: `https://example.test/${this.repository.name}/issues/41` };
    if (this.createTimeoutOnce) {
      this.createTimeoutOnce = false; this.existing = published;
      throw new Error("GitHub create timed out after accepting the issue");
    }
    return published;
  }
}

class RoutingGitHub implements GitHubRuntime {
  readonly operations: RecordedGitHubOperation[] = [];
  private readonly gateways = new Map<string, RecordingRepositoryGateway>();
  async validateRepository(repository: RepositoryConfig) { return { defaultBranch: repository.branch ?? "main" }; }
  forRepository(repository: RepositoryConfig): RecordingRepositoryGateway {
    const key = `${repository.owner}/${repository.name}/${repository.installationId}`;
    let gateway = this.gateways.get(key);
    if (!gateway) { gateway = new RecordingRepositoryGateway(repository, this.operations); this.gateways.set(key, gateway); }
    return gateway;
  }
}

class FailingGitHub extends FakeGitHub {
  constructor(private readonly failingName: string, private readonly reason = `cannot validate ${failingName}`) { super(); }
  override async validateRepository(repository: RepositoryConfig, requirements: RepositoryRequirements) {
    const result = await super.validateRepository(repository, requirements);
    if (repository.name === this.failingName) throw new Error(this.reason);
    return result;
  }
}

class RecordingBuzzNotifier implements BuzzNotifier {
  notifications: BuzzNotification[] = [];
  closeCalls = 0;
  async notify(notification: BuzzNotification): Promise<void> { this.notifications.push(notification); }
  close(): void { this.closeCalls += 1; }
}

const fakePi: Investigator = { investigate: async () => { throw new Error("not called during startup"); } };

function verifiedMessage(content: unknown, outerId: string, innerId = `${outerId}-inner`, sender = "a".repeat(64)) {
  return verifiedContent(JSON.stringify(content), outerId, innerId, sender);
}

function verifiedContent(content: string, outerId: string, innerId = `${outerId}-inner`, sender = "a".repeat(64)) {
  return { outerId, innerId, sender, createdAt: 1_700_000_000, content };
}

test("gives Pi only bounded static tools and a sanitized Accepted Report", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-runtime-static-tools-")); roots.push(root);
  const home = join(root, "home"); const source = join(root, "source"); await mkdir(home); await mkdir(source);
  await git(["init", "--initial-branch=main"], source); await mkdir(join(source, "src"));
  await writeFile(join(source, "src/app.ts"), "export const selectedCommitSource = true;\n"); await git(["add", "src/app.ts"], source);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], source);
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${source}"]\n\tinsteadOf = https://github.com/example/source.git\n`);
  const executable = join(root, "fake-pi.mjs");
  await writeFile(executable, `#!/usr/bin/env node
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
const tools = process.argv[process.argv.indexOf("--tools") + 1];
const expected = "read_report,list_source,search_source,read_source,search_issues,get_issue,submit_investigation";
if (tools !== expected || existsSync(".slopline/report.json")) {
  console.log(JSON.stringify({ type: "response", command: "prompt", success: false, error: tools !== expected ? "unexpected tool allowlist: " + tools : "report leaked into worktree" }));
  setTimeout(() => process.exit(3), 1000);
}
let id = 0;
function call(method, args = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(process.env.SLOPLINE_BRIDGE_SOCKET); let response = "";
    socket.setEncoding("utf8"); socket.once("connect", () => socket.write(JSON.stringify({ id: String(++id), method, args }) + "\\n"));
    socket.on("data", (chunk) => { response += chunk; }); socket.once("error", reject);
    socket.once("close", () => { const parsed = JSON.parse(response); parsed.error ? reject(new Error(parsed.error)) : resolve(parsed.result); });
  });
}
process.stdin.once("data", async () => {
  try {
    const report = await call("read_report"); const list = await call("list_source", {});
    const read = await call("read_source", { path: "src/app.ts" });
    await call("submit_investigation", { result: { schema: "slopline.investigation.v1", disposition: "needs-verification", title: "Static result", summary: "Static summary", analysis: JSON.stringify({ report, list, read }), sourceFindings: [{ path: "src/app.ts", startLine: 1, endLine: 1, observation: "The selected commit contains the inspected declaration." }], missingInformation: [], confidence: 0.5 } });
    console.log(JSON.stringify({ id: "investigate", type: "response", command: "prompt", success: true }));
    console.log(JSON.stringify({ type: "agent_settled" }));
  } catch (error) { console.log(JSON.stringify({ type: "response", command: "prompt", success: false, error: String(error) })); }
});
setTimeout(() => process.exit(5), 5000);
`); await chmod(executable, 0o700);
  const path = join(root, "slopline.yaml"); const intakeSecret = "01".repeat(32); const credential = "provider-only-credential";
  await writeFile(path, yaml(`  - id: static-app
    intakeSecrets: ["${intakeSecret}"]
    source:
      owner: example
      name: source
      installationId: 11
      branch: main
`).replace("executable: /usr/bin/false", `executable: ${executable}`).replace("embedded-test-credential", credential));
  const github = new FakeGitHub(); const originalHome = process.env.HOME; process.env.HOME = home;
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined; const outerId = "private-outer-id";
  try {
    runtime = await createRuntime(await loadConfigFile(path), { github, piVersion: "test" });
    const accepted = runtime.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret,
      report: { schema: "slopline.report.v1", summary: "Sanitized marker", description: "Only the Accepted Report is visible." },
    }, outerId));
    expect(accepted.status).toBe("accepted"); expect((await runtime.processNextReport()).status).toBe("issue_created");
  } finally {
    runtime?.close(); if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }
  const published = github.gateway.createdBodies.join("\n");
  expect(published).toContain("Sanitized marker"); expect(published).toContain("selectedCommitSource");
  expect(published).toContain(`/example/source/blob/${await git(["rev-parse", "HEAD"], source)}/src/app.ts#L1`);
  expect(published).not.toContain(intakeSecret); expect(published).not.toContain(credential); expect(published).not.toContain(outerId);
});

test("rejects create results without valid localized static evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-runtime-create-validation-")); roots.push(root);
  const home = join(root, "home"); const source = join(root, "source"); await mkdir(home); await mkdir(source);
  await git(["init", "--initial-branch=main"], source); await writeFile(join(source, "app.ts"), "export const ready = true;\n"); await git(["add", "app.ts"], source);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], source);
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${source}"]\n\tinsteadOf = https://github.com/example/source.git\n`);
  const path = join(root, "slopline.yaml"); const intakeSecret = "01".repeat(32);
  await writeFile(path, yaml(`  - id: static-app
    intakeSecrets: ["${intakeSecret}"]
    source:
      owner: example
      name: source
      installationId: 11
      branch: main
`).replace("maxAttempts: 3", "maxAttempts: 1"));
  const invalidFindings = [
    [],
    [{ path: "untracked.ts", observation: "This path is not tracked in the selected commit." }],
    [{ path: "app.ts", startLine: 1, endLine: undefined, observation: "The line range is incomplete." }],
    [{ path: "app.ts", startLine: 2, endLine: 1, observation: "The line range is reversed." }],
    [{ path: "app.ts", startLine: 1, endLine: 2, observation: "The line range extends beyond the selected blob." }],
    Array.from({ length: 21 }, () => ({ path: "app.ts", observation: "Too many findings." })),
    [{ path: "app.ts", observation: "x".repeat(2_001) }],
    [{ path: "app.ts", observation: "   " }],
  ];
  let calls = 0;
  const investigator: Investigator = { investigate: async () => {
    calls += 1;
    return {
      schema: "slopline.investigation.v1", disposition: "create", title: "Unsupported conclusion", summary: "No valid localized evidence.",
      analysis: "This conclusion is not anchored to the selected commit.", sourceFindings: invalidFindings[calls - 1]!, missingInformation: [], confidence: 0.9,
    };
  } };
  const github = new FakeGitHub(); const originalHome = process.env.HOME; const originalError = console.error;
  process.env.HOME = home; console.error = () => {}; let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    runtime = await createRuntime(await loadConfigFile(path), { github, investigator, piVersion: "test" });
    for (const [index] of invalidFindings.entries()) {
      runtime.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret,
        report: { schema: "slopline.report.v1", summary: `Invalid finding ${index}`, description: "The result violates the Source Finding contract." } }, `invalid-finding-${index}`));
      await expect(runtime.processNextReport()).resolves.toMatchObject({ status: "failed" });
    }
    expect(github.gateway.createdBodies).toEqual([]);
  } finally {
    runtime?.close(); console.error = originalError; if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }
});

test("suppresses only valid Semantic Duplicates and spam and reconciles a create-timeout marker", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-runtime-dispositions-")); roots.push(root);
  const home = join(root, "home"); const source = join(root, "source"); await mkdir(home); await mkdir(source);
  await git(["init", "--initial-branch=main"], source); await writeFile(join(source, "app.ts"), "export const ready = true;\n"); await git(["add", "app.ts"], source);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], source);
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${source}"]\n\tinsteadOf = https://github.com/example/source.git\n`);
  const path = join(root, "slopline.yaml"); const intakeSecret = "01".repeat(32);
  await writeFile(path, yaml(`  - id: static-app
    buzzChannelId: app-team
    intakeSecrets: ["${intakeSecret}"]
    source:
      owner: example
      name: source
      installationId: 11
      branch: main
`).replace("github:\n", `buzz:\n  communityUrl: wss://buzz.example\n  privateKey: ${"cd".repeat(32)}\n  channelId: engineering\n  timeoutMs: 30000\ngithub:\n`)
    .replace("maxAttempts: 3", "maxAttempts: 2").replace("backoffBaseMs: 100", "backoffBaseMs: 1"));
  const worktreePaths: string[] = [];
  const investigator: Investigator = { investigate: async ({ report, workspace }) => {
    worktreePaths.push(workspace.path);
    const common = { schema: "slopline.investigation.v1" as const, title: "Static triage", summary: "Static summary",
      analysis: "Static analysis only.", sourceFindings: [], missingInformation: [], confidence: 0.7 };
    if (report.summary === "duplicate" || report.summary === "unknown duplicate") {
      return { ...common, disposition: "duplicate", duplicateIssueNumber: report.summary === "duplicate" ? 17 : 999,
        duplicateRationale: "The existing issue describes the same failure." };
    }
    if (report.summary === "reconcile") return { ...common, disposition: "create",
      sourceFindings: [{ path: "app.ts", startLine: 1, endLine: 1, observation: "The inspected declaration is relevant." }] };
    return { ...common, disposition: report.summary === "spam" ? "spam" : "needs-verification" };
  } };
  const github = new FakeGitHub(); github.gateway.issue = { number: 17, title: "Existing failure", state: "open", labels: [],
    url: "https://example.test/issues/17", body: "Same failure", comments: [] };
  const buzz = new RecordingBuzzNotifier();
  const originalHome = process.env.HOME; const originalError = console.error; process.env.HOME = home; console.error = () => {};
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined; let reconciledReportId = "";
  try {
    runtime = await createRuntime(await loadConfigFile(path), { github, investigator, piVersion: "test", buzz });
    const accept = (summary: string, id: string) => runtime!.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret,
      report: { schema: "slopline.report.v1", summary, description: "Disposition behavior." } }, id));
    accept("duplicate", "disposition-duplicate");
    await expect(runtime.processNextReport()).resolves.toMatchObject({ status: "suppressed" });
    accept("spam", "disposition-spam");
    await expect(runtime.processNextReport()).resolves.toMatchObject({ status: "suppressed" });
    const reconciled = accept("reconcile", "disposition-reconcile");
    if (reconciled.status !== "accepted") throw new Error("expected Accepted Report");
    reconciledReportId = reconciled.reportId;
    github.gateway.createTimeoutOnce = true;
    await expect(runtime.processNextReport()).resolves.toMatchObject({ status: "retried", reportId: reconciledReportId });
    expect(await Bun.file(join(worktreePaths.at(-1)!, "app.ts")).exists()).toBeFalse();
    await Bun.sleep(5);
    await expect(runtime.processNextReport()).resolves.toMatchObject({ status: "issue_created", reportId: reconciledReportId });
    expect(await Bun.file(join(worktreePaths.at(-1)!, "app.ts")).exists()).toBeFalse();
    github.gateway.existing = null;
    accept("unknown duplicate", "disposition-unknown-duplicate");
    await expect(runtime.processNextReport()).resolves.toMatchObject({ status: "failed" });
    expect(github.gateway.createdBodies).toHaveLength(1);
    expect(buzz.notifications).toEqual([expect.objectContaining({
      projectId: "static-app", reportId: reconciledReportId, issueRepository: "example/source",
      issueNumber: 1, issueUrl: "https://example.test/issues/1", title: "Static triage", channelId: "app-team",
    })]);
    runtime.close(); runtime.close();
  } finally {
    runtime?.close(); console.error = originalError; if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }
  const db = new Database(join(root, "data/slopline.sqlite"), { readonly: true, strict: true });
  expect(db.query("SELECT issue_number,marker FROM publications WHERE report_id=?").get(reconciledReportId)).toEqual({
    issue_number: 1, marker: `slopline-report:${reconciledReportId}`,
  });
  expect(db.query("SELECT outcome FROM attempts ORDER BY started_at,report_id").all()).toEqual(expect.arrayContaining([
    { outcome: "duplicate" }, { outcome: "spam" }, { outcome: "issue_created" }, { outcome: "failed" },
  ]));
  db.close();
  expect(buzz.closeCalls).toBe(1);
});

test("routes rotating Intake Secrets into one sanitized global FIFO", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-admission-")); roots.push(root);
  const path = join(root, "slopline.yaml");
  const firstSecret = "01".repeat(32); const rotatedSecret = "02".repeat(32); const secondSecret = "03".repeat(32);
  await writeFile(path, yaml(`  - id: first-app
    intakeSecrets: ["${firstSecret}", "${rotatedSecret}"]
    source:
      owner: example
      name: first
      installationId: 11
  - id: second-app
    intakeSecrets: ["${secondSecret}"]
    source:
      owner: example
      name: second
      installationId: 12
`));
  const runtime = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
  const report = { schema: "slopline.report.v1", summary: "Save crashes", description: "The process exits." } as const;
  const accepted = [
    runtime.acceptVerifiedMessage(verifiedContent(`{\n  "schema": "slopline.submission.v1",\n  "intakeSecret": "${firstSecret}",\n  "report": { "schema": "slopline.report.v1", "summary": "Save crashes", "description": "The process exits." }\n}\n`, "outer-1")),
    runtime.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret: rotatedSecret, report }, "outer-2")),
    runtime.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret: secondSecret, report }, "outer-3")),
  ];
  expect(accepted.map((result) => result.status === "accepted" ? result.projectId : null)).toEqual(["first-app", "first-app", "second-app"]);
  for (const result of accepted) {
    expect(result.status).toBe("accepted");
    if (result.status === "accepted") expect(result.reportId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
  runtime.close();

  const databasePath = join(root, "data/slopline.sqlite");
  const db = new Database(databasePath, { readonly: true, strict: true });
  const rows = db.query(`SELECT id,project_id,outer_id,inner_id,sender_public_key,sender_created_at,report_json FROM reports ORDER BY accepted_order`).all() as Array<Record<string, unknown>>;
  const reportIds = accepted.map((result) => result.status === "accepted" ? result.reportId : null);
  expect(rows).toEqual([
    { id: reportIds[0], project_id: "first-app", outer_id: "outer-1", inner_id: "outer-1-inner", sender_public_key: "a".repeat(64), sender_created_at: 1_700_000_000, report_json: JSON.stringify(report) },
    { id: reportIds[1], project_id: "first-app", outer_id: "outer-2", inner_id: "outer-2-inner", sender_public_key: "a".repeat(64), sender_created_at: 1_700_000_000, report_json: JSON.stringify(report) },
    { id: reportIds[2], project_id: "second-app", outer_id: "outer-3", inner_id: "outer-3-inner", sender_public_key: "a".repeat(64), sender_created_at: 1_700_000_000, report_json: JSON.stringify(report) },
  ]);
  expect(db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='inbound_events'").get()).toBeNull();
  db.close();
  const databaseBytes = await readFile(databasePath);
  expect(databaseBytes.includes(firstSecret) || databaseBytes.includes(rotatedSecret) || databaseBytes.includes(secondSecret)).toBeFalse();
});

test("fails a queued Report once when its Project is no longer configured", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-removed-project-")); roots.push(root);
  const path = join(root, "slopline.yaml"); const removedSecret = "01".repeat(32);
  await writeFile(path, yaml(`  - id: removed-app
    intakeSecrets: ["${removedSecret}"]
    source:
      owner: example
      name: removed
      installationId: 11
`));
  const firstRuntime = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
  const accepted = firstRuntime.acceptVerifiedMessage(verifiedMessage({
    schema: "slopline.submission.v1", intakeSecret: removedSecret,
    report: { schema: "slopline.report.v1", summary: "Queued", description: "Waiting for Investigation." },
  }, "removed-project-report"));
  if (accepted.status !== "accepted") throw new Error("expected Accepted Report");
  firstRuntime.close();

  await writeFile(path, yaml(`  - id: replacement-app
    intakeSecrets: ["${"02".repeat(32)}"]
    source:
      owner: example
      name: replacement
      installationId: 12
`));
  const restarted = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
  try {
    await expect(restarted.processNextReport()).resolves.toEqual({ status: "failed", reportId: accepted.reportId });
    await expect(restarted.processNextReport()).resolves.toEqual({ status: "idle" });
  } finally { restarted.close(); }
});

test("silently drops unknown or malformed Intake Secrets before persistence", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-silent-drop-")); roots.push(root);
  const path = join(root, "slopline.yaml"); const activeSecret = "01".repeat(32); const attackerMarker = "attacker-controlled-marker";
  await writeFile(path, yaml(`  - id: first-app
    intakeSecrets: ["${activeSecret}"]
    source:
      owner: example
      name: first
      installationId: 11
`));
  const lines: string[] = []; const originalError = console.error; console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    const runtime = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
    expect(runtime.acceptVerifiedMessage(verifiedMessage({
      schema: "slopline.submission.v1", intakeSecret: "ff".repeat(32),
      report: { schema: "slopline.report.v1", summary: attackerMarker, description: "unknown secret" },
    }, "unknown-outer"))).toEqual({ status: "dropped" });
    expect(runtime.acceptVerifiedMessage(verifiedMessage({
      schema: "slopline.submission.v1", intakeSecret: "not-a-secret",
      report: { schema: "slopline.report.v1", summary: attackerMarker, description: "malformed secret" },
    }, "malformed-outer"))).toEqual({ status: "dropped" });
    expect(runtime.acceptVerifiedMessage(verifiedMessage({
      schema: "slopline.report.v1", summary: attackerMarker, description: "legacy direct report" },
    "legacy-outer"))).toEqual({ status: "dropped" });
    runtime.close();
  } finally { console.error = originalError; }
  expect(lines).toEqual([]);
  const db = new Database(join(root, "data/slopline.sqlite"), { readonly: true, strict: true });
  expect(db.query("SELECT count(*) AS count FROM reports").get()).toEqual({ count: 0 });
  db.close();
});

test("rejects an admitted invalid Bug Report with only a bounded Project diagnostic", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-invalid-report-")); roots.push(root);
  const path = join(root, "slopline.yaml"); const activeSecret = "01".repeat(32); const attackerMarker = "private-invalid-report-marker";
  await writeFile(path, yaml(`  - id: first-app
    intakeSecrets: ["${activeSecret}"]
    source:
      owner: example
      name: first
      installationId: 11
`).replace("level: error", "level: warn"));
  const lines: string[] = []; const originalError = console.error; console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    const runtime = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
    expect(runtime.acceptVerifiedMessage(verifiedMessage({
      schema: "slopline.submission.v1", intakeSecret: activeSecret,
      report: { schema: "slopline.report.v1", summary: attackerMarker, description: "invalid", clientReportId: "forbidden" },
    }, "invalid-outer"))).toEqual({ status: "rejected", reason: "invalid_submission", projectId: "first-app" });
    runtime.close();
  } finally { console.error = originalError; }
  expect(lines).toHaveLength(1);
  const diagnostic = JSON.parse(lines[0]!);
  expect({ level: diagnostic.level, event: diagnostic.event, projectId: diagnostic.projectId, category: diagnostic.category }).toEqual({
    level: "warn", event: "inbox.submission_rejected", projectId: "first-app", category: "invalid_submission",
  });
  expect(lines[0]).not.toContain(activeSecret); expect(lines[0]).not.toContain(attackerMarker); expect(lines[0]).not.toContain("invalid-outer");
  const db = new Database(join(root, "data/slopline.sqlite"), { readonly: true, strict: true });
  expect(db.query("SELECT count(*) AS count FROM reports").get()).toEqual({ count: 0 }); db.close();
});

test("deduplicates transport IDs while accepting distinct messages with identical content", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-transport-duplicates-")); roots.push(root);
  const path = join(root, "slopline.yaml"); const activeSecret = "01".repeat(32);
  await writeFile(path, yaml(`  - id: first-app
    intakeSecrets: ["${activeSecret}"]
    source:
      owner: example
      name: first
      installationId: 11
`));
  const runtime = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
  const submission = { schema: "slopline.submission.v1", intakeSecret: activeSecret,
    report: { schema: "slopline.report.v1", summary: "Same words", description: "Same content is not identity." } } as const;
  const original = runtime.acceptVerifiedMessage(verifiedMessage(submission, "outer-1", "inner-1"));
  expect(runtime.acceptVerifiedMessage(verifiedMessage(submission, "outer-1", "inner-2"))).toEqual({
    status: "duplicate", reason: "transport", projectId: "first-app",
  });
  expect(runtime.acceptVerifiedMessage(verifiedMessage(submission, "outer-2", "inner-1"))).toEqual({
    status: "duplicate", reason: "transport", projectId: "first-app",
  });
  const distinct = runtime.acceptVerifiedMessage(verifiedMessage(submission, "outer-3", "inner-3"));
  expect(original.status).toBe("accepted"); expect(distinct.status).toBe("accepted");
  if (original.status === "accepted" && distinct.status === "accepted") expect(distinct.reportId).not.toBe(original.reportId);
  runtime.close();
  const db = new Database(join(root, "data/slopline.sqlite"), { readonly: true, strict: true });
  expect(db.query("SELECT count(*) AS count FROM reports").get()).toEqual({ count: 2 }); db.close();
});

test("applies sender and global rate limits across all Projects", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-global-limits-")); roots.push(root);
  const path = join(root, "slopline.yaml"); const firstSecret = "01".repeat(32); const secondSecret = "02".repeat(32);
  await writeFile(path, yaml(`  - id: first-app
    intakeSecrets: ["${firstSecret}"]
    source:
      owner: example
      name: first
      installationId: 11
  - id: second-app
    intakeSecrets: ["${secondSecret}"]
    source:
      owner: example
      name: second
      installationId: 12
`).replace("senderPerHour: 100", "senderPerHour: 1").replace("globalPerHour: 1000", "globalPerHour: 2"));
  const runtime = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
  const submission = (intakeSecret: string) => ({ schema: "slopline.submission.v1", intakeSecret,
    report: { schema: "slopline.report.v1", summary: "Rate limited", description: "A valid report." } });
  expect(runtime.acceptVerifiedMessage(verifiedMessage(submission(firstSecret), "outer-1", "inner-1", "a".repeat(64))).status).toBe("accepted");
  expect(runtime.acceptVerifiedMessage(verifiedMessage(submission(firstSecret), "outer-1", "inner-1", "a".repeat(64)))).toEqual({
    status: "duplicate", reason: "transport", projectId: "first-app",
  });
  expect(runtime.acceptVerifiedMessage(verifiedMessage(submission(secondSecret), "outer-2", "inner-2", "a".repeat(64)))).toEqual({
    status: "rejected", reason: "rate_limit", projectId: "second-app",
  });
  expect(runtime.acceptVerifiedMessage(verifiedMessage(submission(secondSecret), "outer-3", "inner-3", "b".repeat(64))).status).toBe("accepted");
  expect(runtime.acceptVerifiedMessage(verifiedMessage(submission(firstSecret), "outer-4", "inner-4", "c".repeat(64)))).toEqual({
    status: "rejected", reason: "rate_limit", projectId: "first-app",
  });
  runtime.close();
  const db = new Database(join(root, "data/slopline.sqlite"), { readonly: true, strict: true });
  expect(db.query("SELECT count(*) AS count FROM reports").get()).toEqual({ count: 2 }); db.close();
});

test("processes the global Project FIFO without exposing Intake Secrets downstream", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-runtime-fifo-")); roots.push(root);
  const home = join(root, "home"); const firstSource = join(root, "first-source"); const secondSource = join(root, "second-source");
  await mkdir(home); await mkdir(firstSource); await mkdir(secondSource);
  const repositories: Array<[string, string]> = [[firstSource, "# first Project\n"], [secondSource, "# second Project\n"]];
  for (const [source, contents] of repositories) {
    await git(["init", "--initial-branch=main"], source); await writeFile(join(source, "README.md"), contents); await git(["add", "README.md"], source);
    await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], source);
  }
  const firstCommit = await git(["rev-parse", "HEAD"], firstSource); const secondCommit = await git(["rev-parse", "HEAD"], secondSource);
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${firstSource}"]\n\tinsteadOf = https://github.com/example/first.git\n[url "file://${secondSource}"]\n\tinsteadOf = https://github.com/example/second.git\n`);

  const path = join(root, "slopline.yaml"); const firstSecret = "01".repeat(32); const secondSecret = "02".repeat(32);
  await writeFile(path, yaml(`  - id: first-app
    intakeSecrets: ["${firstSecret}"]
    source:
      owner: example
      name: first
      installationId: 11
      branch: main
  - id: second-app
    intakeSecrets: ["${secondSecret}"]
    source:
      owner: example
      name: second
      installationId: 12
      branch: main
`));
  const investigationInputs: string[] = []; const acceptedReports: unknown[] = []; const worktreeReportArtifacts: boolean[] = []; const investigatedSources: string[] = [];
  const investigatedCommits: string[] = []; const worktreePaths: string[] = [];
  const investigator: Investigator = { investigate: async (input) => {
    investigationInputs.push(JSON.stringify(input)); acceptedReports.push(input.report);
    worktreeReportArtifacts.push(await Bun.file(join(input.workspace.path, ".slopline/report.json")).exists());
    investigatedSources.push(await readFile(join(input.workspace.path, "README.md"), "utf8")); investigatedCommits.push(input.workspace.commit);
    worktreePaths.push(input.workspace.path);
    return { schema: "slopline.investigation.v1", disposition: "needs-verification", title: "Needs review", summary: "Static review needed",
      analysis: "The report needs developer verification.", sourceFindings: [], missingInformation: [], confidence: 0.4 };
  } };
  const github = new FakeGitHub(); const originalHome = process.env.HOME; process.env.HOME = home; let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  let reportIds: Array<string | null> = [];
  try {
    runtime = await createRuntime(await loadConfigFile(path), { github, investigator, piVersion: "test" });
    const submission = (intakeSecret: string, summary: string) => ({ schema: "slopline.submission.v1", intakeSecret,
      report: { schema: "slopline.report.v1", summary, description: `${summary} details`, app: { commit: "reporter-selected-commit" } } });
    const accepted = [
      runtime.acceptVerifiedMessage(verifiedMessage(submission(firstSecret, "first"), "fifo-1")),
      runtime.acceptVerifiedMessage(verifiedMessage(submission(secondSecret, "second"), "fifo-2")),
      runtime.acceptVerifiedMessage(verifiedMessage(submission(firstSecret, "third"), "fifo-3")),
    ];
    reportIds = accepted.map((result) => result.status === "accepted" ? result.reportId : null);
    expect(await Bun.file(join(root, "data/investigations/first-app/mirror.git/HEAD")).exists()).toBeFalse();
    expect(await Bun.file(join(root, "data/investigations/second-app/mirror.git/HEAD")).exists()).toBeFalse();
    const outcomes = [await runtime.processNextReport()];
    expect(await Bun.file(join(root, "data/investigations/first-app/mirror.git/HEAD")).exists()).toBeTrue();
    expect(await Bun.file(join(root, "data/investigations/second-app/mirror.git/HEAD")).exists()).toBeFalse();
    outcomes.push(await runtime.processNextReport(), await runtime.processNextReport());
    expect(outcomes.map((outcome) => "reportId" in outcome ? outcome.reportId : null)).toEqual(reportIds);
    expect(acceptedReports.map((report: any) => report.summary)).toEqual(["first", "second", "third"]);
    expect(worktreeReportArtifacts).toEqual([false, false, false]);
    expect(investigatedSources).toEqual(["# first Project\n", "# second Project\n", "# first Project\n"]);
    expect(investigatedCommits).toEqual([firstCommit, secondCommit, firstCommit]);
    expect(worktreePaths).toEqual([
      join(root, "data/investigations/first-app/attempts", reportIds[0]!, "1"),
      join(root, "data/investigations/second-app/attempts", reportIds[1]!, "1"),
      join(root, "data/investigations/first-app/attempts", reportIds[2]!, "1"),
    ]);
    for (const worktree of worktreePaths) expect(await Bun.file(join(worktree, "README.md")).exists()).toBeFalse();
  } finally {
    runtime?.close(); if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }
  const downstream = [...investigationInputs, JSON.stringify(acceptedReports), ...github.gateway.createdBodies].join("\n");
  expect(downstream).not.toContain(firstSecret); expect(downstream).not.toContain(secondSecret);
  expect(github.gateway.createdBodies).toHaveLength(3);
  const db = new Database(join(root, "data/slopline.sqlite"), { readonly: true, strict: true });
  expect(db.query(`SELECT project_id,source_owner,source_name,repository_commit FROM attempts ORDER BY rowid`).all()).toEqual([
    { project_id: "first-app", source_owner: "example", source_name: "first", repository_commit: firstCommit },
    { project_id: "second-app", source_owner: "example", source_name: "second", repository_commit: secondCommit },
    { project_id: "first-app", source_owner: "example", source_name: "first", repository_commit: firstCommit },
  ]);
  expect(db.query("SELECT project_id FROM publications ORDER BY rowid").all()).toEqual([
    { project_id: "first-app" }, { project_id: "second-app" }, { project_id: "first-app" },
  ]);
  db.close();
});

test("confines split-Project issue operations and publication audits to the resolved Issue Repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-runtime-repository-roles-")); roots.push(root);
  const home = join(root, "home"); const splitSource = join(root, "split-source"); const unifiedSource = join(root, "unified-source");
  await mkdir(home); await mkdir(splitSource); await mkdir(unifiedSource);
  for (const [source, contents] of [[splitSource, "export const split = true;\n"], [unifiedSource, "export const unified = true;\n"]] as const) {
    await git(["init", "--initial-branch=main"], source); await writeFile(join(source, "app.ts"), contents); await git(["add", "app.ts"], source);
    await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], source);
  }
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]
\tallow = always
[url "file://${splitSource}"]
\tinsteadOf = https://github.com/example/public-source.git
[url "file://${unifiedSource}"]
\tinsteadOf = https://github.com/example/unified.git
`);
  const path = join(root, "slopline.yaml"); const firstSecret = "01".repeat(32); const rotatedSecret = "02".repeat(32); const unifiedSecret = "03".repeat(32);
  await writeFile(path, yaml(`  - id: split-app
    intakeSecrets: ["${firstSecret}", "${rotatedSecret}"]
    source:
      owner: example
      name: public-source
      installationId: 11
      branch: main
    issues:
      owner: example
      name: private-issues
      installationId: 12
  - id: unified-app
    intakeSecrets: ["${unifiedSecret}"]
    source:
      owner: example
      name: unified
      installationId: 13
      branch: main
`).replace("backoffBaseMs: 100", "backoffBaseMs: 1"));
  const github = new RoutingGitHub();
  const investigator: Investigator = { investigate: async (input) => {
    const issues = (input as typeof input & { issueGateway: GitHubGateway }).issueGateway;
    await issues.searchIssues(input.report.summary); await issues.getIssue(17);
    const common = { schema: "slopline.investigation.v1" as const, title: "Static triage", summary: "Static summary",
      analysis: "Static analysis only.", sourceFindings: [{ path: "app.ts", startLine: 1, endLine: 1, observation: "The selected source contains the relevant declaration." }],
      missingInformation: [], confidence: 0.8 };
    return input.report.summary === "duplicate"
      ? { ...common, disposition: "duplicate" as const, duplicateIssueNumber: 17, duplicateRationale: "Same failure." }
      : { ...common, disposition: "needs-verification" as const };
  } };
  const errorLogs: string[] = []; const originalHome = process.env.HOME; const originalError = console.error;
  process.env.HOME = home; console.error = (...values: unknown[]) => { errorLogs.push(values.map(String).join(" ")); };
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined; let splitReportId = ""; let unifiedReportId = "";
  try {
    runtime = await createRuntime(await loadConfigFile(path), { github, investigator, piVersion: "test" });
    runtime.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret: firstSecret,
      report: { schema: "slopline.report.v1", summary: "duplicate", description: "Already tracked." } }, "roles-duplicate"));
    expect(await runtime.processNextReport()).toMatchObject({ status: "suppressed" });

    const splitAccepted = runtime.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret: rotatedSecret,
      report: { schema: "slopline.report.v1", summary: "split publication", description: "Publish privately." } }, "roles-split"));
    if (splitAccepted.status !== "accepted") throw new Error("expected split Accepted Report");
    splitReportId = splitAccepted.reportId;
    github.forRepository({ owner: "example", name: "private-issues", installationId: 12 }).createTimeoutOnce = true;
    expect(await runtime.processNextReport()).toMatchObject({ status: "retried", reportId: splitReportId });
    await Bun.sleep(5);
    expect(await runtime.processNextReport()).toMatchObject({ status: "issue_created", reportId: splitReportId });

    const unifiedAccepted = runtime.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret: unifiedSecret,
      report: { schema: "slopline.report.v1", summary: "unified publication", description: "Use the same runtime path." } }, "roles-unified"));
    if (unifiedAccepted.status !== "accepted") throw new Error("expected Unified Project Accepted Report");
    unifiedReportId = unifiedAccepted.reportId;
    expect(await runtime.processNextReport()).toMatchObject({ status: "issue_created", reportId: unifiedReportId });
  } finally {
    runtime?.close(); console.error = originalError; if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }

  const byRepository = (name: string) => github.operations.filter((operation) => operation.repository.name === name);
  expect(byRepository("public-source").map((operation) => operation.operation)).toEqual(["installationToken", "installationToken", "installationToken"]);
  expect(byRepository("private-issues").map((operation) => operation.operation)).toEqual([
    "searchIssues", "getIssue", "getIssue",
    "searchIssues", "getIssue", "findByMarker", "createIssue",
    "searchIssues", "getIssue", "findByMarker",
  ]);
  expect(byRepository("unified").map((operation) => operation.operation)).toEqual([
    "installationToken", "searchIssues", "getIssue", "findByMarker", "createIssue",
  ]);
  const splitCreation = byRepository("private-issues").find((operation) => operation.operation === "createIssue")?.detail as { body: string; labels: string[] };
  expect(splitCreation.labels).toEqual(["needs-verification"]);
  expect(splitCreation.body).toContain(`/example/public-source/blob/${await git(["rev-parse", "HEAD"], splitSource)}/app.ts#L1`);
  expect(github.operations.some((operation) => operation.repository.name === "public-source" && operation.operation !== "installationToken")).toBeFalse();
  expect(errorLogs.map((line) => JSON.parse(line)).find((record) => record.event === "triage.retry_scheduled")).toMatchObject({
    projectId: "split-app", repositoryRole: "issue", issueRepository: "example/private-issues",
  });
  const db = new Database(join(root, "data/slopline.sqlite"), { readonly: true, strict: true });
  expect(db.query(`SELECT report_id,project_id,issue_owner,issue_name,successful_attempt FROM publications ORDER BY rowid`).all()).toEqual([
    { report_id: splitReportId, project_id: "split-app", issue_owner: "example", issue_name: "private-issues", successful_attempt: 2 },
    { report_id: unifiedReportId, project_id: "unified-app", issue_owner: "example", issue_name: "unified", successful_attempt: 1 },
  ]);
  db.close();
});

test("investigates an explicitly configured Source branch instead of the repository default", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-explicit-branch-")); roots.push(root);
  const home = join(root, "home"); const source = join(root, "source"); await mkdir(home); await mkdir(source);
  await git(["init", "--initial-branch=main"], source); await writeFile(join(source, "version.txt"), "default branch\n"); await git(["add", "version.txt"], source);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "default"], source);
  await git(["checkout", "-b", "release"], source); await writeFile(join(source, "version.txt"), "configured branch\n"); await git(["add", "version.txt"], source);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "release"], source);
  const releaseCommit = await git(["rev-parse", "HEAD"], source); await git(["checkout", "main"], source);
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${source}"]\n\tinsteadOf = https://github.com/example/source.git\n`);
  const path = join(root, "slopline.yaml"); const intakeSecret = "01".repeat(32);
  await writeFile(path, yaml(`  - id: branch-app
    intakeSecrets: ["${intakeSecret}"]
    source:
      owner: example
      name: source
      installationId: 11
      branch: release
`));
  let investigatedContents = ""; let investigatedCommit = "";
  const investigator: Investigator = { investigate: async (input) => {
    investigatedContents = await readFile(join(input.workspace.path, "version.txt"), "utf8"); investigatedCommit = input.workspace.commit;
    return { schema: "slopline.investigation.v1", disposition: "needs-verification", title: "Needs review", summary: "Static review needed",
      analysis: "The report needs developer verification.", sourceFindings: [], missingInformation: [], confidence: 0.4 };
  } };
  const originalHome = process.env.HOME; process.env.HOME = home; let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    runtime = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator, piVersion: "test" });
    runtime.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret,
      report: { schema: "slopline.report.v1", summary: "Release", description: "Inspect the configured branch." } }, "explicit-branch"));
    await expect(runtime.processNextReport()).resolves.toMatchObject({ status: "issue_created" });
  } finally {
    runtime?.close(); if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }
  expect(investigatedContents).toBe("configured branch\n"); expect(investigatedCommit).toBe(releaseCommit);
});

test("permits only one active Investigation across Projects", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-runtime-concurrency-")); roots.push(root);
  const home = join(root, "home"); const firstSource = join(root, "first-source"); const secondSource = join(root, "second-source");
  await mkdir(home); await mkdir(firstSource); await mkdir(secondSource);
  for (const source of [firstSource, secondSource]) {
    await git(["init", "--initial-branch=main"], source); await writeFile(join(source, "README.md"), "# fixture\n"); await git(["add", "README.md"], source);
    await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], source);
  }
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${firstSource}"]\n\tinsteadOf = https://github.com/example/first.git\n[url "file://${secondSource}"]\n\tinsteadOf = https://github.com/example/second.git\n`);
  const path = join(root, "slopline.yaml"); const firstSecret = "01".repeat(32); const secondSecret = "02".repeat(32);
  await writeFile(path, yaml(`  - id: first-app
    intakeSecrets: ["${firstSecret}"]
    source:
      owner: example
      name: first
      installationId: 11
      branch: main
  - id: second-app
    intakeSecrets: ["${secondSecret}"]
    source:
      owner: example
      name: second
      installationId: 12
      branch: main
`));
  let active = 0; let maxActive = 0; let investigationCount = 0; let signalStarted!: () => void; let signalSecondStarted!: () => void; let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
  const secondStarted = new Promise<void>((resolve) => { signalSecondStarted = resolve; });
  const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const investigator: Investigator = { investigate: async () => {
    active += 1; maxActive = Math.max(maxActive, active); investigationCount += 1;
    if (investigationCount === 1) { signalStarted(); await firstReleased; }
    else signalSecondStarted();
    active -= 1;
    return { schema: "slopline.investigation.v1", disposition: "needs-verification", title: "Needs review", summary: "Static review needed",
      analysis: "The report needs developer verification.", sourceFindings: [], missingInformation: [], confidence: 0.4 };
  } };
  const originalHome = process.env.HOME; process.env.HOME = home; let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    runtime = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator, piVersion: "test" });
    const submission = (intakeSecret: string, summary: string) => ({ schema: "slopline.submission.v1", intakeSecret,
      report: { schema: "slopline.report.v1", summary, description: `${summary} details` } });
    runtime.acceptVerifiedMessage(verifiedMessage(submission(firstSecret, "first"), "concurrent-1"));
    runtime.acceptVerifiedMessage(verifiedMessage(submission(secondSecret, "second"), "concurrent-2"));
    const first = runtime.processNextReport(); await firstStarted;
    const second = runtime.processNextReport();
    const secondStartedBeforeRelease = await Promise.race([secondStarted.then(() => true), Bun.sleep(300).then(() => false)]);
    releaseFirst(); await Promise.all([first, second]);
    expect(secondStartedBeforeRelease).toBeFalse(); expect(maxActive).toBe(1); expect(investigationCount).toBe(2);
  } finally {
    releaseFirst(); runtime?.close(); if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }
});

test("refreshes the startup-resolved Source branch on retry and preserves commit audit history", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-runtime-refresh-")); roots.push(root);
  const home = join(root, "home"); const source = join(root, "source"); await mkdir(home); await mkdir(source);
  await git(["init", "--initial-branch=default-source"], source); await writeFile(join(source, "version.txt"), "one\n"); await git(["add", "version.txt"], source);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "first"], source);
  const firstCommit = await git(["rev-parse", "HEAD"], source);
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${source}"]\n\tinsteadOf = https://github.com/example/source.git\n`);
  const path = join(root, "slopline.yaml"); const intakeSecret = "01".repeat(32);
  await writeFile(path, yaml(`  - id: refresh-app
    intakeSecrets: ["${intakeSecret}"]
    source:
      owner: example
      name: source
      installationId: 11
`).replace("backoffBaseMs: 100", "backoffBaseMs: 1").replace("level: error", "level: debug"));
  const investigatedCommits: string[] = []; const worktreePaths: string[] = []; let calls = 0;
  const investigator: Investigator = { investigate: async (input) => {
    calls += 1; investigatedCommits.push(input.workspace.commit); worktreePaths.push(input.workspace.path);
    if (calls === 1) throw new Error("provider unavailable");
    return { schema: "slopline.investigation.v1", disposition: "needs-verification", title: "Needs review", summary: "Static review needed",
      analysis: "The report needs developer verification.", sourceFindings: [], missingInformation: [], confidence: 0.4 };
  } };
  const logs: string[] = []; const originalLog = console.log; const originalError = console.error;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); }; console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  const originalHome = process.env.HOME; process.env.HOME = home; let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined; let reportId = "";
  try {
    runtime = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator, piVersion: "test" });
    const accepted = runtime.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret,
      report: { schema: "slopline.report.v1", summary: "Refresh", description: "Retry on the latest source.", app: { commit: "reporter-choice" } },
    }, "refresh-outer"));
    if (accepted.status !== "accepted") throw new Error("expected Accepted Report"); reportId = accepted.reportId;
    expect((await runtime.processNextReport()).status).toBe("retried");
    expect(await Bun.file(join(worktreePaths[0]!, "version.txt")).exists()).toBeFalse();
    await writeFile(join(source, "version.txt"), "two\n"); await git(["add", "version.txt"], source);
    await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "second"], source);
    await Bun.sleep(5);
    expect((await runtime.processNextReport()).status).toBe("issue_created");
    expect(await Bun.file(join(worktreePaths[1]!, "version.txt")).exists()).toBeFalse();
  } finally {
    runtime?.close(); console.log = originalLog; console.error = originalError;
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }
  const secondCommit = await git(["rev-parse", "HEAD"], source);
  expect(secondCommit).not.toBe(firstCommit); expect(investigatedCommits).toEqual([firstCommit, secondCommit]);
  const db = new Database(join(root, "data/slopline.sqlite"), { readonly: true, strict: true });
  expect(db.query("SELECT attempt,project_id,source_owner,source_name,repository_commit,outcome FROM attempts WHERE report_id=? ORDER BY attempt").all(reportId)).toEqual([
    { attempt: 1, project_id: "refresh-app", source_owner: "example", source_name: "source", repository_commit: firstCommit, outcome: "retry" },
    { attempt: 2, project_id: "refresh-app", source_owner: "example", source_name: "source", repository_commit: secondCommit, outcome: "issue_created" },
  ]);
  db.close();
  const preparedLogs = logs.map((line) => JSON.parse(line)).filter((record) => record.event === "triage.workspace_prepared");
  expect(preparedLogs.map(({ projectId, reportId: loggedReportId, attempt, sourceRepository, commit }) => ({
    projectId, reportId: loggedReportId, attempt, sourceRepository, commit,
  }))).toEqual([
    { projectId: "refresh-app", reportId, attempt: 1, sourceRepository: "example/source", commit: firstCommit },
    { projectId: "refresh-app", reportId, attempt: 2, sourceRepository: "example/source", commit: secondCommit },
  ]);
});

test("records Project and Source Repository identity when checkout setup fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-runtime-setup-failure-")); roots.push(root);
  const home = join(root, "home"); const source = join(root, "source"); await mkdir(home); await mkdir(source);
  await git(["init", "--initial-branch=main"], source); await writeFile(join(source, "README.md"), "# fixture\n"); await git(["add", "README.md"], source);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], source);
  await writeFile(join(home, ".gitconfig"), `[protocol "file"]\n\tallow = always\n[url "file://${source}"]\n\tinsteadOf = https://github.com/example/source.git\n`);
  const path = join(root, "slopline.yaml"); const intakeSecret = "01".repeat(32);
  await writeFile(path, yaml(`  - id: failing-app
    intakeSecrets: ["${intakeSecret}"]
    source:
      owner: example
      name: source
      installationId: 11
      branch: missing
`).replace("maxAttempts: 3", "maxAttempts: 1"));
  const originalHome = process.env.HOME; const originalError = console.error; process.env.HOME = home; console.error = () => {};
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined; let reportId = "";
  try {
    runtime = await createRuntime(await loadConfigFile(path), { github: new FakeGitHub(), investigator: fakePi, piVersion: "test" });
    const accepted = runtime.acceptVerifiedMessage(verifiedMessage({ schema: "slopline.submission.v1", intakeSecret,
      report: { schema: "slopline.report.v1", summary: "Missing branch", description: "Checkout cannot start." },
    }, "setup-failure-outer"));
    if (accepted.status !== "accepted") throw new Error("expected Accepted Report"); reportId = accepted.reportId;
    expect((await runtime.processNextReport()).status).toBe("failed");
  } finally {
    runtime?.close(); console.error = originalError;
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  }
  expect(await Bun.file(join(root, "data/investigations/failing-app/mirror.git/HEAD")).exists()).toBeFalse();
  expect(await Bun.file(join(root, "data/investigations/failing-app/attempts", reportId, "1/README.md")).exists()).toBeFalse();
  const db = new Database(join(root, "data/slopline.sqlite"), { readonly: true, strict: true });
  expect(db.query("SELECT project_id,source_owner,source_name,repository_commit,outcome FROM attempts WHERE report_id=?").get(reportId)).toEqual({
    project_id: "failing-app", source_owner: "example", source_name: "source", repository_commit: null, outcome: "failed",
  });
  db.close();
});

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
