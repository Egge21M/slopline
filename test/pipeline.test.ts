import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SloplineConfig } from "../src/app/config.ts";
import { BuzzNotificationService, type BuzzClientConnector } from "../src/buzz/notifier.ts";
import type { GitHubGateway, IssueDetail, IssueSummary, PublishedIssue } from "../src/github/github-gateway.ts";
import type { Investigator } from "../src/investigation/pi-investigator.ts";
import type { InvestigationResult } from "../src/investigation/result-schema.ts";
import { Logger, type LogFields, type LogLevel } from "../src/logging/logger.ts";
import { ProjectRepositoryCatalog, type PreparedWorkspace, type RepositoryWorkspace } from "../src/repository/workspace.ts";
import { ReportStore } from "../src/storage/report-store.ts";
import { TriagePipeline } from "../src/triage/pipeline.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const config: SloplineConfig = {
  schema: "slopline.config.v1",
  inbox: { privateKey: "00".repeat(32), relays: ["wss://relay.example"] },
  storage: { databasePath: "", investigationRoot: "" },
  databasePath: "", investigationRoot: "", nostrSecret: new Uint8Array(32), relays: ["wss://relay.example"],
  github: { appId: 1, privateKey: "fake" },
  pi: { provider: "fake", model: "fake", reasoning: "high", fastMode: false, executable: "pi", timeoutMs: 1_000, credentials: {} },
  queue: { leaseMs: 60_000, pollMs: 10, maxAttempts: 3, backoffBaseMs: 10, backoffMaxMs: 100 },
  rateLimits: { maxReportBytes: 10_000, senderPerHour: 100, globalPerHour: 1_000 },
  logging: { level: "error" },
  projects: [{ id: "project", intakeSecrets: ["01".repeat(32)], source: { owner: "owner", name: "repo", installationId: 2, branch: "main" } }],
  reports: { maxBytes: 10_000, senderPerHour: 100, globalPerHour: 1_000 }, logLevel: "error",
};

class FakeWorkspace implements RepositoryWorkspace {
  disposed = false;
  async withPreparedWorkspace<T>(reportId: string, attempt: number, onCommitSelected: (commit: string) => void | Promise<void>,
    operation: (workspace: PreparedWorkspace) => Promise<T>): Promise<T> {
    const workspace = { path: "/tmp/fake", commit: "abc123", reportId, attempt };
    await onCommitSelected(workspace.commit);
    try { return await operation(workspace); }
    finally { this.disposed = true; }
  }
}
class FailingSetupWorkspace extends FakeWorkspace {
  override async withPreparedWorkspace<T>(_reportId: string, _attempt: number,
    onCommitSelected: (commit: string) => void | Promise<void>, _operation: (workspace: PreparedWorkspace) => Promise<T>): Promise<T> {
    await onCommitSelected("selected-before-setup"); this.disposed = true; throw new Error("workspace setup failed");
  }
}
function projectRepositories(workspace: RepositoryWorkspace, issueGateway: GitHubGateway): ProjectRepositoryCatalog {
  return new ProjectRepositoryCatalog([{ projectId: "project", source: { owner: "owner", name: "repo" },
    issues: { owner: "owner", name: "repo" }, issueGateway, workspace }]);
}
class FakeGitHub implements GitHubGateway {
  created?: { title: string; body: string; labels: string[] }; existing: PublishedIssue | null = null;
  async installationToken() { return "token"; } async validateAccess() {}
  async searchIssues(): Promise<IssueSummary[]> { return []; }
  async getIssue(): Promise<IssueDetail | null> { return null; }
  async findByMarker(): Promise<PublishedIssue | null> { return this.existing; }
  async createIssue(title: string, body: string, labels: string[]): Promise<PublishedIssue> { this.created = { title, body, labels }; return { number: 42, url: "https://example/issues/42" }; }
}
class CapturingLogger extends Logger {
  records: Array<{ level: LogLevel; event: string; fields: LogFields }> = [];
  override log(level: LogLevel, event: string, fields: LogFields = {}): void { this.records.push({ level, event, fields }); }
}

test("pipeline creates one needs-verification issue and records the publication", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slopline-pipeline-")); dirs.push(dir); const now = new Date("2026-01-01T00:00:00Z"); const clock = { now: () => now };
  const store = new ReportStore(join(dir, "db.sqlite"), clock);
  store.bindProjects([{ id: "project", source: { owner: "owner", name: "repo" }, issues: { owner: "owner", name: "repo" } }]);
  const payload = { schema: "slopline.report.v1" as const, summary: "Save crashes", description: "It exits." };
  const accepted = store.accept({ projectId: "project", report: payload, outerId: "o1", innerId: "i1", senderPublicKey: "a".repeat(64), senderCreatedAt: 1 });
  if (accepted.status !== "accepted") throw new Error("expected Accepted Report");
  const result: InvestigationResult = { schema: "slopline.investigation.v1", disposition: "needs-verification", title: "Save can terminate the app", summary: "Potential null access.",
    analysis: "The code path is plausible but static inspection cannot establish the runtime behavior.", sourceFindings: [], missingInformation: ["Exact input"], confidence: 0.6 };
  const investigator: Investigator = { investigate: async () => result }; const workspace = new FakeWorkspace(); const github = new FakeGitHub(); const logger = new CapturingLogger("debug");
  let sentContent = "";
  const connector: BuzzClientConnector = async () => ({
    community: { channels: { get: async () => ({ messages: { send: async (content) => {
      expect(workspace.disposed).toBeTrue(); sentContent = content; return { id: "buzz-message" };
    } } }) } }, close() {},
  });
  const buzz = new BuzzNotificationService({ communityUrl: "wss://buzz.example", privateKey: "ab".repeat(32),
    channelId: "engineering", timeoutMs: 1_000 }, logger, connector);
  const pipeline = new TriagePipeline(store, projectRepositories(workspace, github), investigator, config, { delayMs: () => 10 }, clock, logger, "test", buzz);
  expect((await pipeline.processNext()).status).toBe("issue_created"); expect(workspace.disposed).toBeTrue(); expect(github.created?.labels).toEqual(["needs-verification"]);
  expect(github.created?.body).toContain("<!-- slopline-report:"); expect(store.publication(accepted.reportId)?.issueNumber).toBe(42);
  expect(logger.records.map((record) => record.event)).toEqual(expect.arrayContaining(["triage.workspace_prepared", "triage.investigation_completed",
    "triage.issue_rendered", "triage.issue_lookup_completed", "triage.issue_publish_started", "triage.issue_published", "triage.publication_recorded"]));
  expect(logger.records.find((record) => record.event === "triage.workspace_prepared")?.fields.repositoryRole).toBe("source");
  expect(logger.records.find((record) => record.event === "triage.issue_published")?.fields).toMatchObject({
    projectId: "project", repositoryRole: "issue", issueRepository: "owner/repo",
  });
  expect(sentContent).toBe("New Issue · project · owner/repo#42\nSave can terminate the app\nhttps://example/issues/42");
  expect(sentContent).not.toContain(payload.description);
  expect(sentContent).not.toContain(result.analysis);
  const row = store.db.query("SELECT state FROM reports WHERE id=?").get(accepted.reportId) as { state: string }; expect(row.state).toBe("issue_created"); store.close();
});

test("every Buzz failure phase preserves the already-terminal Accepted Report", async () => {
  for (const failurePhase of ["connect", "channel_lookup", "publish", "timeout"] as const) {
    const dir = await mkdtemp(join(tmpdir(), `slopline-pipeline-buzz-${failurePhase}-`)); dirs.push(dir);
    const now = new Date("2026-01-01T00:00:00Z"); const clock = { now: () => now };
    const store = new ReportStore(join(dir, "db.sqlite"), clock);
    store.bindProjects([{ id: "project", source: { owner: "owner", name: "repo" }, issues: { owner: "owner", name: "repo" } }]);
    const accepted = store.accept({ projectId: "project", report: { schema: "slopline.report.v1", summary: "Save crashes", description: "It exits." },
      outerId: `outer-${failurePhase}`, innerId: `inner-${failurePhase}`, senderPublicKey: "a".repeat(64), senderCreatedAt: 1 });
    if (accepted.status !== "accepted") throw new Error("expected Accepted Report");
    const investigator: Investigator = { investigate: async () => ({
      schema: "slopline.investigation.v1", disposition: "needs-verification", title: "Save can terminate the app",
      summary: "Potential failure.", analysis: "Developer verification is needed.", sourceFindings: [], missingInformation: [], confidence: 0.5,
    }) };
    const connector: BuzzClientConnector = async () => {
      if (failurePhase === "connect") throw new Error("connect failed");
      return { community: { channels: { get: async () => {
        if (failurePhase === "channel_lookup") throw new Error("lookup failed");
        return { messages: { send: async () => {
          if (failurePhase === "publish") throw new Error("publish failed");
          return await new Promise<{ id: string }>(() => {});
        } } };
      } } }, close() {} };
    };
    const logger = new CapturingLogger("debug");
    const buzz = new BuzzNotificationService({ communityUrl: "wss://buzz.example", privateKey: "ab".repeat(32),
      channelId: "engineering", timeoutMs: 5 }, logger, connector);
    const pipeline = new TriagePipeline(store, projectRepositories(new FakeWorkspace(), new FakeGitHub()), investigator, config,
      { delayMs: () => 10 }, clock, logger, "test", buzz);

    await expect(pipeline.processNext()).resolves.toEqual({ status: "issue_created", reportId: accepted.reportId });
    expect(store.db.query("SELECT state FROM reports WHERE id=?").get(accepted.reportId)).toEqual({ state: "issue_created" });
    expect(logger.records.find(({ event }) => event === "buzz.notification_failed")).toMatchObject({
      level: "warn", fields: { projectId: "project", reportId: accepted.reportId, failurePhase },
    });
    store.close();
  }
});

test("pipeline retries a transient investigator failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slopline-retry-")); dirs.push(dir); const now = new Date("2026-01-01T00:00:00Z"); const clock = { now: () => now };
  const store = new ReportStore(join(dir, "db.sqlite"), clock); store.bindProjects([{ id: "project", source: { owner: "owner", name: "repo" }, issues: { owner: "owner", name: "repo" } }]);
  const payload = { schema: "slopline.report.v1" as const, summary: "Broken", description: "Details" };
  const accepted = store.accept({ projectId: "project", report: payload, outerId: "o1", innerId: "i1", senderPublicKey: "a".repeat(64), senderCreatedAt: 1 });
  if (accepted.status !== "accepted") throw new Error("expected Accepted Report");
  const pipeline = new TriagePipeline(store, projectRepositories(new FakeWorkspace(), new FakeGitHub()),
    { investigate: async () => { throw new Error("provider unavailable"); } }, config,
    { delayMs: () => 10 }, clock, new Logger("error"), "test");
  expect((await pipeline.processNext()).status).toBe("retried"); const row = store.db.query("SELECT state,next_attempt_at FROM reports WHERE id=?").get(accepted.reportId) as { state: string; next_attempt_at: string };
  expect(row.state).toBe("received"); expect(row.next_attempt_at).toBe(new Date(now.getTime() + 10).toISOString()); store.close();
});

test("pipeline audits a selected commit when later workspace setup fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slopline-setup-audit-")); dirs.push(dir); const now = new Date("2026-01-01T00:00:00Z"); const clock = { now: () => now };
  const store = new ReportStore(join(dir, "db.sqlite"), clock); store.bindProjects([{ id: "project", source: { owner: "owner", name: "repo" }, issues: { owner: "owner", name: "repo" } }]);
  const accepted = store.accept({ projectId: "project", report: { schema: "slopline.report.v1", summary: "Broken", description: "Details" },
    outerId: "o1", innerId: "i1", senderPublicKey: "a".repeat(64), senderCreatedAt: 1 });
  if (accepted.status !== "accepted") throw new Error("expected Accepted Report");
  const workspace = new FailingSetupWorkspace();
  const pipeline = new TriagePipeline(store, projectRepositories(workspace, new FakeGitHub()),
    { investigate: async () => { throw new Error("must not investigate"); } }, config,
    { delayMs: () => 10 }, clock, new Logger("error"), "test");
  expect((await pipeline.processNext()).status).toBe("retried"); expect(workspace.disposed).toBeTrue();
  expect(store.db.query("SELECT project_id,source_owner,source_name,repository_commit,outcome FROM attempts WHERE report_id=?").get(accepted.reportId)).toEqual({
    project_id: "project", source_owner: "owner", source_name: "repo", repository_commit: "selected-before-setup", outcome: "retry",
  });
  store.close();
});
