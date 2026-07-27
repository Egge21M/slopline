import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, type SloplineConfig } from "./config.ts";
import { BuzzNotificationService, type BuzzNotifier } from "../buzz/notifier.ts";
import { GitHubAppRuntime, type GitHubRuntime } from "../github/github-gateway.ts";
import { ReportInbox } from "../inbox/report-inbox.ts";
import { PiInvestigator, type Investigator } from "../investigation/pi-investigator.ts";
import { Logger } from "../logging/logger.ts";
import { identityFromSecret } from "../nostr/identity.ts";
import { NostrTransport } from "../nostr/transport.ts";
import { GitRepositoryWorkspace, ProjectRepositoryCatalog } from "../repository/workspace.ts";
import { ExponentialBackoff, systemClock } from "../shared/time.ts";
import { ReportStore } from "../storage/report-store.ts";
import { TriagePipeline } from "../triage/pipeline.ts";

export interface ResolvedProject {
  id: string;
  intakeSecrets: string[];
  source: SloplineConfig["projects"][number]["source"] & { branch: string };
  issues: SloplineConfig["projects"][number]["source"];
}
export interface RuntimeDependencies { github?: GitHubRuntime; investigator?: Investigator; piVersion?: string; buzz?: BuzzNotifier }

export async function createRuntime(providedConfig?: SloplineConfig, dependencies: RuntimeDependencies = {}) {
  const config = providedConfig ?? await loadConfig();
  const logger = new Logger(config.logLevel); const identity = identityFromSecret(config.nostrSecret);
  const store = new ReportStore(config.databasePath, systemClock);
  const githubRuntime = dependencies.github ?? new GitHubAppRuntime(config.github);
  const buzz = config.buzz ? dependencies.buzz ?? new BuzzNotificationService(config.buzz, logger) : undefined;
  let nostr: NostrTransport | undefined;
  try {
    const projects: ResolvedProject[] = [];
    for (const project of config.projects) {
      const issues = project.issues ?? project.source;
      const unified = !project.issues;
      const sourceValidation = await githubRuntime.validateRepository(project.source, unified ? { contents: "read", issues: "write" } : { contents: "read" });
      if (!unified) await githubRuntime.validateRepository(issues, { issues: "write" });
      projects.push({
        id: project.id,
        intakeSecrets: [...project.intakeSecrets],
        source: { ...project.source, branch: project.source.branch ?? sourceValidation.defaultBranch },
        issues: { ...issues },
      });
    }
    store.bindProjects(projects);
    const inbox = new ReportInbox(store, config.reports, projects, logger); nostr = new NostrTransport(config.relays, identity, store, inbox, logger);
    const repositories = new ProjectRepositoryCatalog(projects.map((configuredProject) => ({
      projectId: configuredProject.id,
      source: configuredProject.source,
      issues: configuredProject.issues,
      issueGateway: githubRuntime.forRepository(configuredProject.issues),
      workspace: new GitRepositoryWorkspace(join(config.investigationRoot, configuredProject.id),
        githubRuntime.forRepository(configuredProject.source), configuredProject.source),
    })));
    const investigator = dependencies.investigator ?? new PiInvestigator(config, logger);
    const piVersion = dependencies.piVersion ?? JSON.parse(await readFile(new URL("../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url), "utf8")).version;
    const pipeline = new TriagePipeline(store, repositories, investigator, config,
      new ExponentialBackoff(config.queue.backoffBaseMs, config.queue.backoffMaxMs), systemClock, logger, piVersion, buzz);
    let processingTail = Promise.resolve();
    const processNextReport = async () => {
      const predecessor = processingTail; let release!: () => void;
      processingTail = new Promise<void>((resolve) => { release = resolve; });
      await predecessor;
      try { return await pipeline.processNext(); }
      finally { release(); }
    };
    let closed = false;
    return {
      config, projects, publicKey: identity.publicKey, logger,
      acceptVerifiedMessage: (message: Parameters<ReportInbox["accept"]>[0]) => inbox.accept(message),
      processNextReport,
      publishRelayList: (signal: AbortSignal) => nostr!.publishRelayList(signal),
      runIntake: (signal: AbortSignal) => nostr!.run(signal),
      close: () => { if (closed) return; closed = true; nostr?.close(); buzz?.close(); store.close(); },
    };
  } catch (error) { nostr?.close(); buzz?.close(); store.close(); throw error; }
}

export async function runWorker(providedConfig?: SloplineConfig): Promise<void> {
  const runtime = await createRuntime(providedConfig); const config = runtime.config; const controller = new AbortController();
  const shutdown = () => controller.abort(); process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
  try {
    await runtime.publishRelayList(controller.signal);
    const intake = runtime.runIntake(controller.signal);
    runtime.logger.log("info", "worker.started", {
      publicKey: runtime.publicKey,
      relays: config.relays.length,
      projects: config.projects.length,
      provider: config.pi.provider,
      model: config.pi.model,
    });
    while (!controller.signal.aborted) {
      const outcome = await runtime.processNextReport();
      if (outcome.status === "idle") await Bun.sleep(config.queue.pollMs);
    }
    await intake;
  } finally { runtime.close(); process.off("SIGINT", shutdown); process.off("SIGTERM", shutdown); runtime.logger.log("info", "worker.stopped"); }
}
