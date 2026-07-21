import { parseBugReport } from "./report-schema.ts";
import { asError } from "../shared/errors.ts";
import type { AcceptanceResult, ReportStore, VerifiedNip17Message } from "../storage/report-store.ts";

export class ReportInbox {
  constructor(private readonly store: ReportStore, private readonly limits: { maxBytes: number; senderPerHour: number; globalPerHour: number }) {}

  accept(message: VerifiedNip17Message): AcceptanceResult {
    if (!this.store.withinRateLimits(message.sender, this.limits.senderPerHour, this.limits.globalPerHour)) return this.store.accept(message, null, "rate_limit");
    let report;
    try {
      report = parseBugReport(message.content, this.limits.maxBytes);
    } catch (error) {
      return this.store.accept(message, null, asError(error).message);
    }
    return this.store.accept(message, report);
  }
}
