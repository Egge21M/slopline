import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SloplineConfig } from "../src/app/config.ts";
import type { GitHubGateway } from "../src/github/github-gateway.ts";
import { PiInvestigator } from "../src/investigation/pi-investigator.ts";
import type { InvestigationResult } from "../src/investigation/result-schema.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

test("Pi adapter uses a separate JSONL RPC process and accepts only the submitted result", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-pi-")); dirs.push(root); const workspace = join(root, "workspace"); await mkdir(join(workspace, ".slopline"), { recursive: true });
  const result: InvestigationResult = { schema: "slopline.investigation.v1", disposition: "create", title: "Issue", summary: "Summary", analysis: "Analysis", evidence: [], suspectedLocations: [], missingInformation: [], confidence: 0.7 };
  const executable = join(root, "fake-pi.mjs");
  await writeFile(executable, `#!/usr/bin/env node
import { createConnection } from "node:net";
process.stdin.setEncoding("utf8");
process.stdin.once("data", () => {
  const socket = createConnection(process.env.SLOPLINE_BRIDGE_SOCKET);
  socket.once("connect", () => socket.end(JSON.stringify({ id: "1", method: "submit_investigation", args: { result: ${JSON.stringify(result)} } }) + "\\n"));
  socket.on("data", () => {});
  socket.once("close", () => { console.log(JSON.stringify({ id: "investigate", type: "response", command: "prompt", success: true })); console.log(JSON.stringify({ type: "agent_settled" })); });
});
setTimeout(() => process.exit(2), 5000);
`); await chmod(executable, 0o700);
  const config: SloplineConfig = {
    databasePath: join(root, "db"), investigationRoot: root, nostrSecret: new Uint8Array(32), relays: ["wss://relay.example"],
    github: { appId: 1, installationId: 1, privateKeyPath: "", owner: "owner", repo: "repo", branch: "main" },
    pi: { provider: "fake", model: "fake", thinking: "off", executable, timeoutMs: 3_000, credentialEnv: [] },
    queue: { leaseMs: 1_000, pollMs: 10, maxAttempts: 1, backoffBaseMs: 10, backoffMaxMs: 10 },
    reports: { maxBytes: 1_000, senderPerHour: 10, globalPerHour: 10 }, shell: { timeoutMs: 1_000, maxOutputBytes: 1_000 },
    preparationCommands: [], logLevel: "error",
  };
  const github = {} as GitHubGateway; const investigator = new PiInvestigator(config, github);
  const received = await investigator.investigate({ reportId: "report", workspace: { path: workspace, reportPath: join(workspace, ".slopline", "report.json"), commit: "abc", reportId: "report", attempt: 1 } });
  expect(received).toEqual(result); expect(await Bun.file(join(root, "runtime", "report-1")).exists()).toBeFalse();
});
