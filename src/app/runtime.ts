import { readFile } from "node:fs/promises";
import { loadConfig, type SloplineConfig } from "./config.ts";
import { GitHubAppGateway } from "../github/github-gateway.ts";
import { ReportInbox } from "../inbox/report-inbox.ts";
import { PiInvestigator } from "../investigation/pi-investigator.ts";
import { Logger } from "../logging/logger.ts";
import { identityFromSecret } from "../nostr/identity.ts";
import { NostrTransport } from "../nostr/transport.ts";
import { GitRepositoryWorkspace } from "../repository/workspace.ts";
import { ExponentialBackoff, systemClock } from "../shared/time.ts";
import { ReportStore } from "../storage/report-store.ts";
import { TriagePipeline } from "../triage/pipeline.ts";

export async function createRuntime(config: SloplineConfig = loadConfig()) {
  const logger = new Logger(config.logLevel); const identity = identityFromSecret(config.nostrSecret);
  const store = new ReportStore(config.databasePath, systemClock); const github = new GitHubAppGateway(config.github);
  let nostr: NostrTransport | undefined;
  try {
    await github.validateAccess();
    const inbox = new ReportInbox(store, config.reports); nostr = new NostrTransport(config.relays, identity, store, inbox, logger);
    const workspaces = new GitRepositoryWorkspace(config.investigationRoot, github, config.github, config.preparationCommands);
    const investigator = new PiInvestigator(config, github, logger);
    const packageJson = JSON.parse(await readFile(new URL("../../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url), "utf8"));
    const pipeline = new TriagePipeline(store, workspaces, investigator, github, config,
      new ExponentialBackoff(config.queue.backoffBaseMs, config.queue.backoffMaxMs), systemClock, logger, packageJson.version);
    return { config, publicKey: identity.publicKey, logger, store, nostr, pipeline };
  } catch (error) { nostr?.close(); store.close(); throw error; }
}

export async function runWorker(config: SloplineConfig = loadConfig()): Promise<void> {
  const runtime = await createRuntime(config); const controller = new AbortController();
  const shutdown = () => controller.abort(); process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
  try {
    await runtime.nostr.publishRelayList(controller.signal);
    const intake = runtime.nostr.run(controller.signal);
    runtime.logger.log("info", "worker.started", {
      publicKey: runtime.publicKey,
      relays: config.relays.length,
      owner: config.github.owner,
      repository: config.github.repo,
      provider: config.pi.provider,
      model: config.pi.model,
    });
    while (!controller.signal.aborted) {
      const outcome = await runtime.pipeline.processNext();
      if (outcome.status === "idle") await Bun.sleep(config.queue.pollMs);
    }
    await intake;
  } finally { runtime.nostr.close(); runtime.store.close(); process.off("SIGINT", shutdown); process.off("SIGTERM", shutdown); runtime.logger.log("info", "worker.stopped"); }
}
