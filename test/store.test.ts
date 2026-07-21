import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ReportStore, type VerifiedNip17Message } from "../src/storage/report-store.ts";
import type { Clock } from "../src/shared/time.ts";
import type { BugReportV1 } from "../src/inbox/report-schema.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const report: BugReportV1 = { schema: "slopline.report.v1", id: "client-1", summary: "Broken", description: "Details" };
function message(outerId: string, innerId = `${outerId}-inner`): VerifiedNip17Message { return { outerId, innerId, sender: "a".repeat(64), createdAt: 1, content: JSON.stringify(report), rawOuter: "{}" }; }

describe("ReportStore", () => {
  test("persists, deduplicates, and leases a report atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slopline-store-")); dirs.push(dir); const now = new Date("2026-01-01T00:00:00Z");
    const store = new ReportStore(join(dir, "db.sqlite"), { now: () => now });
    const accepted = store.accept(message("outer-1"), report); expect(accepted.status).toBe("accepted");
    expect(store.accept(message("outer-1"), report).status).toBe("duplicate");
    expect(store.accept(message("outer-2"), report).reason).toBe("logical_report");
    const claimed = store.claim(60_000)!; expect(claimed.id).toBe(accepted.reportId!); expect(claimed.attempt).toBe(1); expect(store.claim(60_000)).toBeNull();
    store.close();
  });
  test("recovers an expired lease", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slopline-lease-")); dirs.push(dir); let now = new Date("2026-01-01T00:00:00Z");
    const clock: Clock = { now: () => now }; const store = new ReportStore(join(dir, "db.sqlite"), clock); store.accept(message("outer-1"), report);
    expect(store.claim(100)!.attempt).toBe(1); now = new Date(now.getTime() + 101); expect(store.claim(100)!.attempt).toBe(2); store.close();
  });
});
