import { INTAKE_SECRET_PATTERN, parseSubmission } from "./report-schema.ts";
import type { Logger } from "../logging/logger.ts";
import type { AcceptanceResult, ReportStore, VerifiedNip17Message } from "../storage/report-store.ts";

export class ReportInbox {
  private readonly projectIdByIntakeSecret: Map<string, string>;
  constructor(
    private readonly store: ReportStore,
    private readonly limits: { maxBytes: number; senderPerHour: number; globalPerHour: number },
    projects: Array<{ id: string; intakeSecrets: string[] }>,
    private readonly logger: Logger,
  ) {
    this.projectIdByIntakeSecret = new Map(projects.flatMap((project) => project.intakeSecrets.map((secret) => [secret, project.id])));
  }

  accept(message: VerifiedNip17Message): AcceptanceResult {
    if (Buffer.byteLength(message.content, "utf8") > this.limits.maxBytes) return { status: "dropped" };
    let candidate: unknown;
    try {
      candidate = JSON.parse(message.content);
    } catch { return { status: "dropped" }; }
    if (!candidate || typeof candidate !== "object") return { status: "dropped" };
    const intakeSecret = (candidate as Record<string, unknown>).intakeSecret;
    if (typeof intakeSecret !== "string" || !INTAKE_SECRET_PATTERN.test(intakeSecret)) return { status: "dropped" };
    const projectId = this.projectIdByIntakeSecret.get(intakeSecret);
    if (!projectId) return { status: "dropped" };
    let submission;
    try { submission = parseSubmission(message.content, this.limits.maxBytes); }
    catch {
      this.logger.log("warn", "inbox.submission_rejected", { projectId, category: "invalid_submission" });
      return { status: "rejected", reason: "invalid_submission", projectId };
    }
    if (this.store.isTransportDuplicate(message.outerId, message.innerId)) {
      return { status: "duplicate", reason: "transport", projectId };
    }
    if (!this.store.withinRateLimits(message.sender, this.limits.senderPerHour, this.limits.globalPerHour)) {
      this.logger.log("warn", "inbox.submission_rejected", { projectId, category: "rate_limit" });
      return { status: "rejected", reason: "rate_limit", projectId };
    }
    return this.store.accept({
      projectId,
      report: submission.report,
      outerId: message.outerId,
      innerId: message.innerId,
      senderPublicKey: message.sender,
      senderCreatedAt: message.createdAt,
    });
  }
}
