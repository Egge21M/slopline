import { loadConfig } from "./config.ts";
import { runWorker } from "./runtime.ts";
import { identityFromSecret } from "../nostr/identity.ts";
import { ReportStore } from "../storage/report-store.ts";
import { systemClock } from "../shared/time.ts";
import { GitHubAppGateway } from "../github/github-gateway.ts";
import { ReportInbox } from "../inbox/report-inbox.ts";
import { Logger } from "../logging/logger.ts";
import { NostrTransport } from "../nostr/transport.ts";
import { asError } from "../shared/errors.ts";

const usage = `Usage: slopline <command>\n\nCommands:\n  init    Initialize DB, validate configuration and GitHub, publish relays\n  run     Run the inbox and triage worker\n  schema  Print the report JSON Schema\n`;

export async function main(args: string[]): Promise<void> {
  try {
    const command = args[0];
    if (command === "run") return await runWorker();
    if (command === "schema") return await import("./schema.ts").then((module) => module.printReportSchema());
    if (command === "init") return await initialize(args.slice(1));
    if (command === "--help" || command === "-h" || command === "help") { console.log(usage); return; }
    console.error(usage); process.exitCode = command ? 2 : 0;
  } catch (error) { const value = asError(error); console.error(JSON.stringify({ timestamp: new Date().toISOString(), level: "error", event: "fatal", error: { name: value.name, message: value.message } })); process.exitCode = 1; }
}

async function initialize(args: string[]): Promise<void> {
  if (args.length) throw new Error(`Unknown init option: ${args[0]}`);
  const config = loadConfig();
  const identity = identityFromSecret(config.nostrSecret);
  const store = new ReportStore(config.databasePath, systemClock); const logger = new Logger(config.logLevel);
  try {
    const github = new GitHubAppGateway(config.github); await github.validateAccess();
    const inbox = new ReportInbox(store, config.reports);
    const transport = new NostrTransport(config.relays, identity, store, inbox, logger);
    try { await transport.publishRelayList(); } finally { transport.close(); }
    logger.log("info", "init.completed", { publicKey: identity.publicKey, relays: config.relays.length, owner: config.github.owner, repository: config.github.repo });
  } finally { store.close(); }
}
