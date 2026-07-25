import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ReportStore, type NewAcceptedReport } from "../src/storage/report-store.ts";
import type { Clock } from "../src/shared/time.ts";
import type { BugReportV1 } from "../src/inbox/report-schema.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const report: BugReportV1 = { schema: "slopline.report.v1", summary: "Broken", description: "Details" };
function acceptedReport(outerId: string, innerId = `${outerId}-inner`): NewAcceptedReport {
  return { projectId: "project", report, outerId, innerId, senderPublicKey: "a".repeat(64), senderCreatedAt: 1 };
}
function bindProject(store: ReportStore): void {
  store.bindProjects([{ id: "project", source: { owner: "owner", name: "source" }, issues: { owner: "owner", name: "issues" } }]);
}

describe("ReportStore", () => {
  test("rejects the disposable pre-Project persistence schema", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slopline-legacy-store-")); dirs.push(dir); const path = join(dir, "db.sqlite");
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec(`
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES(1, '2026-01-01T00:00:00Z'), (2, '2026-01-01T00:00:00Z');
      CREATE TABLE reports(id TEXT PRIMARY KEY, client_report_id TEXT NOT NULL);
    `);
    legacy.close();
    expect(() => new ReportStore(path, { now: () => new Date("2026-01-01T00:00:00Z") })).toThrow("pre-release database is incompatible");
  });

  test("persists, deduplicates, and leases a report atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slopline-store-")); dirs.push(dir); const now = new Date("2026-01-01T00:00:00Z");
    const store = new ReportStore(join(dir, "db.sqlite"), { now: () => now }); bindProject(store);
    const accepted = store.accept(acceptedReport("outer-1")); expect(accepted.status).toBe("accepted");
    expect(store.accept(acceptedReport("outer-1")).status).toBe("duplicate");
    expect(store.accept(acceptedReport("outer-2", "outer-1-inner")).status).toBe("duplicate");
    if (accepted.status !== "accepted") throw new Error("expected Accepted Report");
    const claimed = store.claim(60_000)!; expect(claimed.id).toBe(accepted.reportId); expect(claimed.projectId).toBe("project"); expect(claimed.attempt).toBe(1); expect(store.claim(60_000)).toBeNull();
    store.close();
  });
  test("recovers an expired lease", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slopline-lease-")); dirs.push(dir); let now = new Date("2026-01-01T00:00:00Z");
    const clock: Clock = { now: () => now }; const store = new ReportStore(join(dir, "db.sqlite"), clock); bindProject(store); store.accept(acceptedReport("outer-1"));
    expect(store.claim(100)!.attempt).toBe(1); now = new Date(now.getTime() + 101); expect(store.claim(100)!.attempt).toBe(2); store.close();
  });
});
