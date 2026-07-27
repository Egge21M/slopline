import type { SloplineConfig } from "../app/config.ts";
import type { BuzzNotification, BuzzNotifier } from "../buzz/notifier.ts";
import { renderIssue } from "../github/github-gateway.ts";
import type { Investigator } from "../investigation/pi-investigator.ts";
import { validateInvestigationAgainstSource } from "../investigation/result-schema.ts";
import { SourceTools } from "../investigation/source-tools.ts";
import type { Logger } from "../logging/logger.ts";
import type { ProjectRepositoryCatalog } from "../repository/workspace.ts";
import { asError, isRetryable, SloplineError } from "../shared/errors.ts";
import type { BackoffPolicy, Clock } from "../shared/time.ts";
import type { ReportStore } from "../storage/report-store.ts";

export type ProcessOutcome = { status: "idle" } | { status: "issue_created" | "suppressed" | "retried" | "failed"; reportId: string };

export class TriagePipeline {
  private readonly buzzChannelByProject: ReadonlyMap<string, string>;
  constructor(private readonly store: ReportStore, private readonly repositories: ProjectRepositoryCatalog, private readonly investigator: Investigator,
    private readonly config: SloplineConfig, private readonly backoff: BackoffPolicy,
    private readonly clock: Clock, private readonly logger: Logger, private readonly piVersion: string,
    private readonly buzz?: BuzzNotifier) {
    this.buzzChannelByProject = new Map(config.projects.flatMap((project) => project.buzzChannelId ? [[project.id, project.buzzChannelId]] : []));
  }

  async processNext(): Promise<ProcessOutcome> {
    const report = this.store.claim(this.config.queue.leaseMs);
    if (!report) return { status: "idle" };
    const started = this.clock.now().getTime(); let selectedCommit: string | undefined; let sourceRepository: string | undefined;
    let activeRepositoryContext: { repositoryRole: "source" | "issue"; issueRepository?: string } | undefined;
    const correlated = (fields: Record<string, unknown> = {}) => ({
      projectId: report.projectId, reportId: report.id, attempt: report.attempt,
      ...(sourceRepository ? { sourceRepository } : {}),
      ...(selectedCommit ? { commit: selectedCommit } : {}), ...activeRepositoryContext, ...fields,
    });
    const heartbeat = setInterval(() => {
      if (!this.store.renewLease(report, this.config.queue.leaseMs)) this.logger.log("error", "triage.lease_lost", correlated());
    }, Math.max(1_000, Math.floor(this.config.queue.leaseMs / 3)));
    try {
      const project = this.repositories.forProject(report.projectId);
      const resolvedSourceRepository = `${project.source.owner}/${project.source.name}`;
      const resolvedIssueRepository = `${project.issues.owner}/${project.issues.name}`;
      const sourceContext = { repositoryRole: "source" as const };
      const issueContext = { repositoryRole: "issue" as const, issueRepository: resolvedIssueRepository };
      sourceRepository = resolvedSourceRepository;
      this.logger.log("info", "triage.started", correlated({ provider: this.config.pi.provider, model: this.config.pi.model }));
      const attempt = { reportId: report.id, attempt: report.attempt, projectId: report.projectId, source: project.source,
        provider: this.config.pi.provider, model: this.config.pi.model, piVersion: this.piVersion };
      this.store.recordAttemptContext(attempt);
      activeRepositoryContext = sourceContext;
      const outcome: ProcessOutcome | { status: "publication_recorded"; notification: BuzzNotification; reconciled: boolean } = await project.workspace.withPreparedWorkspace(report.id, report.attempt, (commit) => {
        selectedCommit = commit; this.store.recordAttemptCommit(report.id, report.attempt, commit);
      }, async (workspace) => {
      this.logger.log("debug", "triage.workspace_prepared", correlated());
      activeRepositoryContext = undefined;
      const investigation = await this.investigator.investigate({ projectId: report.projectId,
        sourceRepository: resolvedSourceRepository, issueRepository: resolvedIssueRepository, issueGateway: project.issueGateway,
        reportId: report.id, report: report.report, workspace });
      activeRepositoryContext = sourceContext;
      const result = await validateInvestigationAgainstSource(investigation, () => SourceTools.create(workspace.path, workspace.commit));
      activeRepositoryContext = undefined;
      this.logger.log("debug", "triage.investigation_completed", correlated({ disposition: result.disposition,
        confidence: result.confidence, sourceFindingCount: result.sourceFindings.length,
        missingInformationCount: result.missingInformation.length }));
      if (result.disposition === "duplicate") {
        activeRepositoryContext = issueContext;
        if (!result.duplicateIssueNumber || !(await project.issueGateway.getIssue(result.duplicateIssueNumber))) throw new SloplineError("Pi referenced a duplicate issue that does not exist", "terminal");
        this.logger.log("debug", "triage.duplicate_validated", correlated({ ...issueContext, issueNumber: result.duplicateIssueNumber }));
        activeRepositoryContext = undefined;
        this.store.completeSuppressed(report, result);
        this.finished("suppressed", correlated(), started);
        activeRepositoryContext = sourceContext;
        return { status: "suppressed", reportId: report.id };
      }
      if (result.disposition === "spam") {
        this.store.completeSuppressed(report, result); this.finished("suppressed", correlated(), started);
        activeRepositoryContext = sourceContext;
        return { status: "suppressed", reportId: report.id };
      }
      const rendered = renderIssue(report.report, result, report.id, workspace.commit, project.source);
      this.logger.log("debug", "triage.issue_rendered", correlated({ disposition: result.disposition,
        bodyBytes: Buffer.byteLength(rendered.body), labels: rendered.labels }));
      activeRepositoryContext = issueContext;
      const existing = await project.issueGateway.findByMarker(rendered.marker);
      this.logger.log("debug", "triage.issue_lookup_completed", correlated({ ...issueContext, existingIssueNumber: existing?.number }));
      if (!existing) this.logger.log("debug", "triage.issue_publish_started", correlated(issueContext));
      const published = existing ?? await project.issueGateway.createIssue(rendered.title, rendered.body, rendered.labels);
      this.logger.log("debug", existing ? "triage.issue_reconciled" : "triage.issue_published", correlated({
        ...issueContext, issueNumber: published.number, issueUrl: published.url }));
      activeRepositoryContext = undefined;
      this.store.completePublication(report, project.issues, published.number, published.url, rendered.marker, result);
      this.logger.log("debug", "triage.publication_recorded", correlated({ ...issueContext, issueNumber: published.number }));
      activeRepositoryContext = sourceContext;
      return { status: "publication_recorded", reconciled: Boolean(existing), notification: {
        projectId: report.projectId,
        reportId: report.id,
        issueRepository: resolvedIssueRepository,
        issueNumber: published.number,
        issueUrl: published.url,
        title: rendered.title,
        channelId: this.buzzChannelByProject.get(report.projectId),
      } };
      });
      activeRepositoryContext = undefined;
      if (outcome.status !== "publication_recorded") return outcome;
      clearInterval(heartbeat);
      if (this.buzz) {
        try { await this.buzz.notify(outcome.notification); }
        catch (error) {
          this.logger.log("warn", "buzz.notification_failed", {
            projectId: outcome.notification.projectId,
            reportId: outcome.notification.reportId,
            issueRepository: outcome.notification.issueRepository,
            issueNumber: outcome.notification.issueNumber,
            issueUrl: outcome.notification.issueUrl,
            channelId: outcome.notification.channelId ?? this.config.buzz?.channelId,
            failurePhase: "publish",
            error: asError(error),
          });
        }
      }
      this.finished("issue_created", correlated(), started, { issueNumber: outcome.notification.issueNumber, reconciled: outcome.reconciled });
      return { status: "issue_created", reportId: report.id };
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
