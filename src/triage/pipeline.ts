import type { SloplineConfig } from "../app/config.ts";
import { issueMarker, renderIssue, type GitHubGateway } from "../github/github-gateway.ts";
import type { Investigator } from "../investigation/pi-investigator.ts";
import type { Logger } from "../logging/logger.ts";
import type { ProjectWorkspaceCatalog } from "../repository/workspace.ts";
import { asError, isRetryable, SloplineError } from "../shared/errors.ts";
import type { BackoffPolicy, Clock } from "../shared/time.ts";
import type { ReportStore } from "../storage/report-store.ts";

export type ProcessOutcome = { status: "idle" } | { status: "issue_created" | "suppressed" | "retried" | "failed"; reportId: string };

export class TriagePipeline {
  constructor(private readonly store: ReportStore, private readonly workspaces: ProjectWorkspaceCatalog, private readonly investigator: Investigator,
    private readonly github: GitHubGateway, private readonly config: SloplineConfig, private readonly backoff: BackoffPolicy,
    private readonly clock: Clock, private readonly logger: Logger, private readonly piVersion: string) {}

  async processNext(): Promise<ProcessOutcome> {
    const report = this.store.claim(this.config.queue.leaseMs);
    if (!report) return { status: "idle" };
    const started = this.clock.now().getTime(); let selectedCommit: string | undefined; let sourceRepository: string | undefined;
    const correlated = (fields: Record<string, unknown> = {}) => ({
      projectId: report.projectId, reportId: report.id, attempt: report.attempt,
      ...(sourceRepository ? { sourceRepository } : {}),
      ...(selectedCommit ? { commit: selectedCommit } : {}), ...fields,
    });
    const heartbeat = setInterval(() => {
      if (!this.store.renewLease(report, this.config.queue.leaseMs)) this.logger.log("error", "triage.lease_lost", correlated());
    }, Math.max(1_000, Math.floor(this.config.queue.leaseMs / 3)));
    try {
      const project = this.workspaces.forProject(report.projectId);
      const resolvedSourceRepository = `${project.source.owner}/${project.source.name}`;
      sourceRepository = resolvedSourceRepository;
      this.logger.log("info", "triage.started", correlated({ provider: this.config.pi.provider, model: this.config.pi.model }));
      const attempt = { reportId: report.id, attempt: report.attempt, projectId: report.projectId, source: project.source,
        provider: this.config.pi.provider, model: this.config.pi.model, piVersion: this.piVersion };
      this.store.recordAttemptContext(attempt);
      return await project.workspace.withPreparedWorkspace(report.id, report.attempt, report.report, (commit) => {
        selectedCommit = commit; this.store.recordAttemptCommit(report.id, report.attempt, commit);
      }, async (workspace) => {
      this.logger.log("debug", "triage.workspace_prepared", correlated());
      const result = await this.investigator.investigate({ projectId: report.projectId,
        sourceRepository: resolvedSourceRepository, reportId: report.id, workspace });
      this.logger.log("debug", "triage.investigation_completed", correlated({ disposition: result.disposition,
        confidence: result.confidence, evidenceCount: result.evidence.length, suspectedLocationCount: result.suspectedLocations.length,
        missingInformationCount: result.missingInformation.length, artifactCount: result.artifactPaths?.length ?? 0 }));
      if (result.artifactPaths?.length) {
        const retained = await project.workspace.retainEvidence(workspace, result.artifactPaths);
        this.logger.log("debug", "triage.evidence_retained", correlated({ requestedCount: result.artifactPaths.length, retainedCount: retained.length }));
      }
      if (result.disposition === "duplicate") {
        if (!result.duplicateIssueNumber || !(await this.github.getIssue(result.duplicateIssueNumber))) throw new SloplineError("Pi referenced a duplicate issue that does not exist", "terminal");
        this.store.completeSuppressed(report, result);
        this.finished("suppressed", correlated(), started);
        return { status: "suppressed", reportId: report.id };
      }
      if (result.disposition === "spam") {
        this.store.completeSuppressed(report, result); this.finished("suppressed", correlated(), started);
        return { status: "suppressed", reportId: report.id };
      }
      const rendered = renderIssue(report.report, result, report.id, workspace.commit);
      this.logger.log("debug", "triage.issue_rendered", correlated({ disposition: result.disposition,
        bodyBytes: Buffer.byteLength(rendered.body), labels: rendered.labels }));
      const existing = await this.github.findByMarker(rendered.marker);
      this.logger.log("debug", "triage.issue_lookup_completed", correlated({ existingIssueNumber: existing?.number }));
      if (!existing) this.logger.log("debug", "triage.issue_publish_started", correlated());
      const published = existing ?? await this.github.createIssue(rendered.title, rendered.body, rendered.labels);
      this.logger.log("debug", existing ? "triage.issue_reconciled" : "triage.issue_published", correlated({
        issueNumber: published.number, issueUrl: published.url }));
      this.store.completePublication(report, published.number, published.url, rendered.marker, result);
      this.logger.log("debug", "triage.publication_recorded", correlated({ issueNumber: published.number }));
      this.finished("issue_created", correlated(), started, { issueNumber: published.number, reconciled: Boolean(existing) });
      return { status: "issue_created", reportId: report.id };
      });
    } catch (value) {
      const error = asError(value); const retry = isRetryable(value) && report.attempt < this.config.queue.maxAttempts;
      const retryAt = retry ? new Date(this.clock.now().getTime() + this.backoff.delayMs(report.attempt)) : null;
      this.store.fail(report, error, retryAt);
      this.logger.log("debug", "triage.failure_recorded", correlated({ retry, retryAt: retryAt?.toISOString(), error }));
      this.logger.error(retry ? "triage.retry_scheduled" : "triage.failed", error, correlated({ durationMs: this.clock.now().getTime() - started }));
      return { status: retry ? "retried" : "failed", reportId: report.id };
    } finally {
      clearInterval(heartbeat);
    }
  }
  private finished(state: string, context: Record<string, unknown>, started: number, fields: Record<string, unknown> = {}): void {
    this.logger.log("info", "triage.finished", { ...context, state, durationMs: this.clock.now().getTime() - started, ...fields });
  }
}
