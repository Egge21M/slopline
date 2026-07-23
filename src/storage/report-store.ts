import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { BugReportV1 } from "../inbox/report-schema.ts";
import type { InvestigationResult } from "../investigation/result-schema.ts";
import { SloplineError } from "../shared/errors.ts";
import type { Clock } from "../shared/time.ts";

export type ReportState = "received" | "investigating" | "issue_created" | "suppressed" | "failed";
export interface VerifiedNip17Message { outerId: string; innerId: string; sender: string; createdAt: number; content: string; rawOuter: string }
export interface AcceptanceResult { status: "accepted" | "duplicate" | "rejected"; reportId?: string; reason?: string }
export interface ClaimedReport { id: string; sender: string; clientReportId: string; report: BugReportV1; attempt: number; leaseToken: string }
export interface AttemptRecord { reportId: string; attempt: number; commit: string; provider: string; model: string; piVersion: string }

const migrations = [`
CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS relay_cursors(relay_url TEXT PRIMARY KEY, last_created_at INTEGER NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbound_events(
  outer_id TEXT PRIMARY KEY, inner_id TEXT UNIQUE NOT NULL, sender TEXT NOT NULL, created_at INTEGER NOT NULL,
  received_at TEXT NOT NULL, raw_outer TEXT NOT NULL, decrypted_content TEXT NOT NULL, disposition TEXT NOT NULL, reason TEXT
);
CREATE TABLE IF NOT EXISTS reports(
  id TEXT PRIMARY KEY, sender TEXT NOT NULL, client_report_id TEXT NOT NULL, original_json TEXT NOT NULL, normalized_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('received','investigating','issue_created','suppressed','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, lease_token TEXT, lease_expires_at TEXT,
  suppression_reason TEXT, duplicate_issue_number INTEGER, terminal_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(sender, client_report_id)
);
CREATE INDEX IF NOT EXISTS reports_due ON reports(state, next_attempt_at, lease_expires_at);
CREATE TABLE IF NOT EXISTS attempts(
  report_id TEXT NOT NULL REFERENCES reports(id), attempt INTEGER NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
  repository_commit TEXT, provider TEXT, model TEXT, pi_version TEXT, outcome TEXT, result_json TEXT, error TEXT,
  PRIMARY KEY(report_id, attempt)
);
CREATE TABLE IF NOT EXISTS publications(
  report_id TEXT PRIMARY KEY REFERENCES reports(id), issue_number INTEGER NOT NULL, issue_url TEXT NOT NULL,
  marker TEXT UNIQUE NOT NULL, published_at TEXT NOT NULL
);`, `
CREATE TABLE project_bindings(
  project_id TEXT PRIMARY KEY,
  source_owner TEXT NOT NULL,
  source_name TEXT NOT NULL,
  issue_owner TEXT NOT NULL,
  issue_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);`];

export interface ProjectBinding {
  id: string;
  source: { owner: string; name: string };
  issues: { owner: string; name: string };
}

export class ReportStore {
  readonly db: Database;
  constructor(path: string, private readonly clock: Clock) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }
  close(): void { this.db.close(); }
  private migrate(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (const [index, migration] of migrations.entries()) {
      const version = index + 1;
      if (this.db.query("SELECT 1 FROM schema_migrations WHERE version=?").get(version)) continue;
      this.db.transaction(() => {
        this.db.exec(migration);
        this.db.query("INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)").run(version, this.clock.now().toISOString());
      })();
    }
  }

  bindProjects(projects: ProjectBinding[]): void {
    this.db.transaction(() => {
      for (const project of projects) {
        const existing = this.db.query(`SELECT source_owner,source_name,issue_owner,issue_name FROM project_bindings WHERE project_id=?`).get(project.id) as {
          source_owner: string; source_name: string; issue_owner: string; issue_name: string;
        } | null;
        if (existing) {
          this.assertRepositoryBinding(project.id, "Source", existing.source_owner, existing.source_name, project.source);
          this.assertRepositoryBinding(project.id, "Issue", existing.issue_owner, existing.issue_name, project.issues);
          continue;
        }
        this.db.query(`INSERT INTO project_bindings(project_id,source_owner,source_name,issue_owner,issue_name,created_at) VALUES(?,?,?,?,?,?)`).run(
          project.id, project.source.owner, project.source.name, project.issues.owner, project.issues.name, this.clock.now().toISOString());
      }
    })();
  }

  private assertRepositoryBinding(projectId: string, role: "Source" | "Issue", owner: string, name: string, configured: { owner: string; name: string }): void {
    if (owner === configured.owner && name === configured.name) return;
    throw new SloplineError(`Project ${projectId} ${role} Repository binding changed from ${owner}/${name} to ${configured.owner}/${configured.name}`, "configuration");
  }

  accept(message: VerifiedNip17Message, report: BugReportV1 | null, reason?: string): AcceptanceResult {
    return this.db.transaction(() => {
      const now = this.clock.now().toISOString();
      try {
        this.db.query(`INSERT INTO inbound_events(outer_id,inner_id,sender,created_at,received_at,raw_outer,decrypted_content,disposition,reason)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(message.outerId, message.innerId, message.sender, message.createdAt, now, message.rawOuter, message.content, report ? "accepted" : "rejected", reason ?? null);
      } catch (error) {
        if (String(error).includes("UNIQUE")) return { status: "duplicate" as const, reason: "nostr_event" };
        throw error;
      }
      if (!report) return { status: "rejected" as const, reason };
      const id = crypto.randomUUID();
      try {
        this.db.query(`INSERT INTO reports(id,sender,client_report_id,original_json,normalized_json,state,next_attempt_at,created_at,updated_at)
          VALUES(?,?,?,?,?,'received',?,?,?)`).run(id, message.sender, report.id, message.content, JSON.stringify(report), now, now, now);
      } catch (error) {
        if (String(error).includes("UNIQUE")) {
          this.db.query("UPDATE inbound_events SET disposition='duplicate',reason='logical_report' WHERE outer_id=?").run(message.outerId);
          return { status: "duplicate" as const, reason: "logical_report" };
        }
        throw error;
      }
      return { status: "accepted" as const, reportId: id };
    })();
  }

  withinRateLimits(sender: string, senderLimit: number, globalLimit: number): boolean {
    const since = new Date(this.clock.now().getTime() - 60 * 60_000).toISOString();
    const senderCount = Number((this.db.query("SELECT count(*) AS count FROM inbound_events WHERE disposition='accepted' AND sender=? AND received_at>=?").get(sender, since) as any).count);
    const globalCount = Number((this.db.query("SELECT count(*) AS count FROM inbound_events WHERE disposition='accepted' AND received_at>=?").get(since) as any).count);
    return senderCount < senderLimit && globalCount < globalLimit;
  }

  rejectEnvelope(outerId: string, sender: string, createdAt: number, rawOuter: string, reason: string): void {
    this.db.query(`INSERT OR IGNORE INTO inbound_events(outer_id,inner_id,sender,created_at,received_at,raw_outer,decrypted_content,disposition,reason)
      VALUES(?,?,?,?,?,?,?,'rejected',?)`).run(outerId, `invalid:${outerId}`, sender, createdAt, this.clock.now().toISOString(), rawOuter, "", reason);
  }

  claim(leaseMs: number): ClaimedReport | null {
    return this.db.transaction(() => {
      const now = this.clock.now(); const iso = now.toISOString();
      this.db.query(`UPDATE attempts SET finished_at=?,outcome='lease_expired',error='lease expired'
        WHERE finished_at IS NULL AND EXISTS(SELECT 1 FROM reports WHERE reports.id=attempts.report_id AND reports.state='investigating' AND reports.lease_expires_at<=?)`).run(iso, iso);
      this.db.query(`UPDATE reports SET state='received',lease_token=NULL,lease_expires_at=NULL,updated_at=?
        WHERE state='investigating' AND lease_expires_at <= ?`).run(iso, iso);
      const row = this.db.query(`SELECT id,sender,client_report_id,normalized_json,attempt_count FROM reports
        WHERE state='received' AND next_attempt_at <= ? ORDER BY created_at LIMIT 1`).get(iso) as Record<string, unknown> | null;
      if (!row) return null;
      const token = crypto.randomUUID(); const attempt = Number(row.attempt_count) + 1; const id = String(row.id);
      const changed = this.db.query(`UPDATE reports SET state='investigating',attempt_count=?,lease_token=?,lease_expires_at=?,updated_at=?
        WHERE id=? AND state='received'`).run(attempt, token, new Date(now.getTime() + leaseMs).toISOString(), iso, id).changes;
      if (changed !== 1) return null;
      this.db.query("INSERT INTO attempts(report_id,attempt,started_at) VALUES(?,?,?)").run(id, attempt, iso);
      return { id, sender: String(row.sender), clientReportId: String(row.client_report_id), report: JSON.parse(String(row.normalized_json)), attempt, leaseToken: token };
    })();
  }
  renewLease(report: ClaimedReport, leaseMs: number): boolean {
    const now = this.clock.now();
    return this.db.query(`UPDATE reports SET lease_expires_at=?,updated_at=? WHERE id=? AND state='investigating' AND lease_token=?`).run(
      new Date(now.getTime() + leaseMs).toISOString(), now.toISOString(), report.id, report.leaseToken).changes === 1;
  }

  startAttempt(record: AttemptRecord): void {
    this.db.query(`UPDATE attempts SET repository_commit=?,provider=?,model=?,pi_version=? WHERE report_id=? AND attempt=?`).run(
      record.commit, record.provider, record.model, record.piVersion, record.reportId, record.attempt);
  }
  completeSuppressed(report: ClaimedReport, result: InvestigationResult): void {
    const now = this.clock.now().toISOString();
    this.db.transaction(() => {
      this.assertLease(report);
      this.db.query(`UPDATE attempts SET finished_at=?,outcome=?,result_json=? WHERE report_id=? AND attempt=?`).run(now, result.disposition, JSON.stringify(result), report.id, report.attempt);
      this.db.query(`UPDATE reports SET state='suppressed',suppression_reason=?,duplicate_issue_number=?,lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE id=?`).run(
        result.disposition === "duplicate" ? result.duplicateRationale ?? "duplicate" : result.analysis, result.duplicateIssueNumber ?? null, now, report.id);
    })();
  }
  completePublication(report: ClaimedReport, issueNumber: number, issueUrl: string, marker: string, result: InvestigationResult): void {
    const now = this.clock.now().toISOString();
    this.db.transaction(() => {
      this.assertLease(report);
      this.db.query("INSERT OR IGNORE INTO publications(report_id,issue_number,issue_url,marker,published_at) VALUES(?,?,?,?,?)").run(report.id, issueNumber, issueUrl, marker, now);
      this.db.query("UPDATE attempts SET finished_at=?,outcome=?,result_json=? WHERE report_id=? AND attempt=?").run(now, "issue_created", JSON.stringify(result), report.id, report.attempt);
      this.db.query("UPDATE reports SET state='issue_created',lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE id=?").run(now, report.id);
    })();
  }
  fail(report: ClaimedReport, error: Error, retryAt: Date | null): void {
    const now = this.clock.now().toISOString();
    this.db.transaction(() => {
      this.assertLease(report);
      const outcome = retryAt ? "retry" : "failed";
      this.db.query("UPDATE attempts SET finished_at=?,outcome=?,error=? WHERE report_id=? AND attempt=?").run(now, outcome, error.message, report.id, report.attempt);
      this.db.query(`UPDATE reports SET state=?,next_attempt_at=?,terminal_error=?,lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE id=?`).run(
        retryAt ? "received" : "failed", (retryAt ?? this.clock.now()).toISOString(), retryAt ? null : error.message, now, report.id);
    })();
  }
  publication(reportId: string): { issueNumber: number; issueUrl: string } | null {
    const row = this.db.query("SELECT issue_number,issue_url FROM publications WHERE report_id=?").get(reportId) as Record<string, unknown> | null;
    return row ? { issueNumber: Number(row.issue_number), issueUrl: String(row.issue_url) } : null;
  }
  cursor(relay: string): number | null {
    const row = this.db.query("SELECT last_created_at FROM relay_cursors WHERE relay_url=?").get(relay) as { last_created_at: number } | null;
    return row?.last_created_at ?? null;
  }
  updateCursor(relay: string, createdAt: number): void {
    this.db.query(`INSERT INTO relay_cursors(relay_url,last_created_at,updated_at) VALUES(?,?,?)
      ON CONFLICT(relay_url) DO UPDATE SET last_created_at=max(last_created_at,excluded.last_created_at),updated_at=excluded.updated_at`).run(relay, createdAt, this.clock.now().toISOString());
  }
  private assertLease(report: ClaimedReport): void {
    const row = this.db.query("SELECT lease_token,state FROM reports WHERE id=?").get(report.id) as { lease_token: string; state: string } | null;
    if (!row || row.state !== "investigating" || row.lease_token !== report.leaseToken) throw new Error(`Lease lost for report ${report.id}`);
  }
}
