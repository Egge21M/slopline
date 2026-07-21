import { loadConfig } from "./config.ts";
import { runWorker } from "./runtime.ts";
import { createIdentity, loadIdentity } from "../nostr/identity.ts";
import { ReportStore } from "../storage/report-store.ts";
import { systemClock } from "../shared/time.ts";
import { GitHubAppGateway } from "../github/github-gateway.ts";
import { ReportInbox } from "../inbox/report-inbox.ts";
import { Logger } from "../logging/logger.ts";
import { NostrTransport } from "../nostr/transport.ts";
import { asError } from "../shared/errors.ts";
import { readFile, stat } from "node:fs/promises";

const usage = `Usage: slopline <command>\n\nCommands:\n  init [--import-secret-file PATH]  Create/import identity, initialize DB, validate GitHub, publish relays\n  run                               Run the inbox and triage worker\n  schema                            Print the report JSON Schema\n`;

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
  const importIndex = args.indexOf("--import-secret-file"); const importPath = importIndex >= 0 ? args[importIndex + 1] : undefined;
  if (importIndex >= 0 && !importPath) throw new Error("--import-secret-file requires a path");
  if (args.some((arg) => arg !== "--import-secret-file" && arg !== importPath)) throw new Error(`Unknown init option: ${args.find((arg) => arg !== "--import-secret-file" && arg !== importPath)}`);
  if (importPath && ((await stat(importPath)).mode & 0o077) !== 0) throw new Error("Imported Nostr secret file must not be accessible by group or others");
  const imported = importPath ? (await readFile(importPath, "utf8")).trim() : undefined;
  const config = loadConfig();
  let identity: { publicKey: string };
  try {
    identity = await loadIdentity(config.nostrSecretPath);
    if (imported) throw new Error("Refusing to replace the existing Nostr identity");
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    identity = await createIdentity(config.nostrSecretPath, imported);
  }
  const store = new ReportStore(config.databasePath, systemClock); const logger = new Logger(config.logLevel);
  try {
    const github = new GitHubAppGateway(config.github); await github.validateAccess();
    const loaded = await loadIdentity(config.nostrSecretPath); const inbox = new ReportInbox(store, config.reports);
    const transport = new NostrTransport(config.relays, loaded, store, inbox, logger);
    try { await transport.publishRelayList(); } finally { transport.close(); }
    logger.log("info", "init.completed", { publicKey: identity.publicKey, relays: config.relays.length, owner: config.github.owner, repository: config.github.repo });
  } finally { store.close(); }
}
