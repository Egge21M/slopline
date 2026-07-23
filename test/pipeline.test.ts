import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SloplineConfig } from "../src/app/config.ts";
import type { GitHubGateway, IssueDetail, IssueSummary, PublishedIssue } from "../src/github/github-gateway.ts";
import type { Investigator } from "../src/investigation/pi-investigator.ts";
import type { InvestigationResult } from "../src/investigation/result-schema.ts";
import { Logger, type LogFields, type LogLevel } from "../src/logging/logger.ts";
import type { PreparedWorkspace, RepositoryWorkspace } from "../src/repository/workspace.ts";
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
  reports: { maxBytes: 10_000, senderPerHour: 100, globalPerHour: 1_000 }, shell: { timeoutMs: 1_000, maxOutputBytes: 10_000 }, preparationCommands: [], logLevel: "error",
};

class FakeWorkspace implements RepositoryWorkspace {
  disposed = false;
  async prepare(reportId: string, attempt: number): Promise<PreparedWorkspace> { return { path: "/tmp/fake", reportPath: "/tmp/fake/report.json", commit: "abc123", reportId, attempt }; }
  async retainEvidence(_workspace: PreparedWorkspace, paths: string[]): Promise<string[]> { return paths; }
  async dispose(): Promise<void> { this.disposed = true; }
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
  const result: InvestigationResult = { schema: "slopline.investigation.v1", disposition: "needs-verification", title: "Save can terminate the app", summary: "Potential null access.", analysis: "The code path is plausible but no reproducer was available.", evidence: [{ claim: "save.ts dereferences an optional value", source: "src/save.ts:10" }], suspectedLocations: ["src/save.ts:10"], missingInformation: ["Exact input"], confidence: 0.6 };
  const investigator: Investigator = { investigate: async () => result }; const workspace = new FakeWorkspace(); const github = new FakeGitHub(); const logger = new CapturingLogger("debug");
  const pipeline = new TriagePipeline(store, workspace, investigator, github, config, { delayMs: () => 10 }, clock, logger, "test");
  expect((await pipeline.processNext()).status).toBe("issue_created"); expect(workspace.disposed).toBeTrue(); expect(github.created?.labels).toEqual(["needs-verification"]);
  expect(github.created?.body).toContain("<!-- slopline-report:"); expect(store.publication(accepted.reportId)?.issueNumber).toBe(42);
  expect(logger.records.map((record) => record.event)).toEqual(expect.arrayContaining(["triage.workspace_prepared", "triage.investigation_completed",
    "triage.issue_rendered", "triage.issue_lookup_completed", "triage.issue_publish_started", "triage.issue_published", "triage.publication_recorded"]));
  const row = store.db.query("SELECT state FROM reports WHERE id=?").get(accepted.reportId) as { state: string }; expect(row.state).toBe("issue_created"); store.close();
});

test("pipeline retries a transient investigator failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slopline-retry-")); dirs.push(dir); const now = new Date("2026-01-01T00:00:00Z"); const clock = { now: () => now };
  const store = new ReportStore(join(dir, "db.sqlite"), clock); store.bindProjects([{ id: "project", source: { owner: "owner", name: "repo" }, issues: { owner: "owner", name: "repo" } }]);
  const payload = { schema: "slopline.report.v1" as const, summary: "Broken", description: "Details" };
  const accepted = store.accept({ projectId: "project", report: payload, outerId: "o1", innerId: "i1", senderPublicKey: "a".repeat(64), senderCreatedAt: 1 });
  if (accepted.status !== "accepted") throw new Error("expected Accepted Report");
  const pipeline = new TriagePipeline(store, new FakeWorkspace(), { investigate: async () => { throw new Error("provider unavailable"); } }, new FakeGitHub(), config, { delayMs: () => 10 }, clock, new Logger("error"), "test");
  expect((await pipeline.processNext()).status).toBe("retried"); const row = store.db.query("SELECT state,next_attempt_at FROM reports WHERE id=?").get(accepted.reportId) as { state: string; next_attempt_at: string };
  expect(row.state).toBe("received"); expect(row.next_attempt_at).toBe(new Date(now.getTime() + 10).toISOString()); store.close();
});
