import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SloplineConfig } from "../src/app/config.ts";
import type { GitHubGateway } from "../src/github/github-gateway.ts";
import { PiInvestigator, summarizePiRpcEvent } from "../src/investigation/pi-investigator.ts";
import { Logger, type LogFields, type LogLevel } from "../src/logging/logger.ts";
import type { InvestigationResult } from "../src/investigation/result-schema.ts";
import { git } from "./support/git.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function prepareWorkspace(workspace: string): Promise<string> {
  await mkdir(workspace, { recursive: true }); await git(["init", "--initial-branch=main"], workspace);
  await writeFile(join(workspace, "README.md"), "# fixture\n"); await git(["add", "README.md"], workspace);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], workspace);
  return git(["rev-parse", "HEAD"], workspace);
}

class CapturingLogger extends Logger {
  records: Array<{ level: LogLevel; event: string; fields: LogFields }> = [];
  override log(level: LogLevel, event: string, fields: LogFields = {}): void { this.records.push({ level, event, fields }); }
}

test("Pi adapter keeps its bridge socket short when the investigation path is long", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-pi-")); dirs.push(root); const workspace = join(root, "workspace"); const commit = await prepareWorkspace(workspace);
  const investigationRoot = join(root, "investigations-" + "x".repeat(140));
  const result: InvestigationResult = { schema: "slopline.investigation.v1", disposition: "create", title: "Issue", summary: "Summary", analysis: "Analysis",
    sourceFindings: [{ path: "README.md", observation: "The fixture contains the inspected source." }], missingInformation: [], confidence: 0.7 };
  const executable = join(root, "fake-pi.mjs");
  await writeFile(executable, `#!/usr/bin/env node
import { createConnection } from "node:net";
if (process.env.SLOPLINE_PI_FAST_MODE !== "true") process.exit(3);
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
    schema: "slopline.config.v1",
    inbox: { privateKey: "00".repeat(32), relays: ["wss://relay.example"] },
    storage: { databasePath: join(root, "db"), investigationRoot },
    databasePath: join(root, "db"), investigationRoot, nostrSecret: new Uint8Array(32), relays: ["wss://relay.example"],
    github: { appId: 1, privateKey: "fake" },
    pi: { provider: "fake", model: "fake", reasoning: "off", fastMode: true, executable, timeoutMs: 3_000, credentials: {} },
    queue: { leaseMs: 1_000, pollMs: 10, maxAttempts: 1, backoffBaseMs: 10, backoffMaxMs: 10 },
    rateLimits: { maxReportBytes: 1_000, senderPerHour: 10, globalPerHour: 10 },
    logging: { level: "error" },
    projects: [{ id: "project", intakeSecrets: ["01".repeat(32)], source: { owner: "owner", name: "repo", installationId: 1, branch: "main" } }],
    reports: { maxBytes: 1_000, senderPerHour: 10, globalPerHour: 10 }, logLevel: "error",
  };
  const logger = new CapturingLogger("debug"); const github = {} as GitHubGateway; const investigator = new PiInvestigator(config, logger);
  const received = await investigator.investigate({ projectId: "project", sourceRepository: "owner/source",
    issueRepository: "owner/issues", issueGateway: github, reportId: "report",
    report: { schema: "slopline.report.v1", summary: "Broken", description: "Details" },
    workspace: { path: workspace, commit, reportId: "report", attempt: 1 } });
  expect(received).toEqual(result); expect(await Bun.file(join(investigationRoot, "runtime", "report-1")).exists()).toBeFalse();
  expect(logger.records.map((record) => record.event)).toContain("pi.bridge_request");
  expect(logger.records.map((record) => record.event)).toContain("pi.bridge_completed");
  expect(logger.records.find((record) => record.event === "pi.rpc_event" && record.fields.rpcEvent === "agent_settled")).toBeDefined();
  const completed = logger.records.find((record) => record.event === "pi.completed");
  expect(completed?.fields.disposition).toBe("create");
  expect(completed?.fields).toMatchObject({ projectId: "project", sourceRepository: "owner/source", issueRepository: "owner/issues",
    reportId: "report", attempt: 1, commit });
});

test("Pi adapter never exposes stderr contents through logs or retry errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-pi-stderr-")); dirs.push(root);
  const workspace = join(root, "workspace"); const commit = await prepareWorkspace(workspace);
  const reportMarker = "private-report-marker"; const credentialMarker = "private-credential-marker";
  const executable = join(root, "fake-pi.mjs");
  await writeFile(executable, `#!/usr/bin/env node
import { spawn } from "node:child_process";
process.stdin.once("data", () => {
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { stdio: ["ignore", "inherit", "ignore"] }).unref();
  console.error(${JSON.stringify(reportMarker)});
  console.error(process.env.FAKE_API_KEY);
  process.exit(7);
});
`); await chmod(executable, 0o700);
  const config: SloplineConfig = {
    schema: "slopline.config.v1",
    inbox: { privateKey: "00".repeat(32), relays: ["wss://relay.example"] },
    storage: { databasePath: join(root, "db"), investigationRoot: join(root, "investigations") },
    databasePath: join(root, "db"), investigationRoot: join(root, "investigations"), nostrSecret: new Uint8Array(32), relays: ["wss://relay.example"],
    github: { appId: 1, privateKey: "fake" },
    pi: { provider: "fake", model: "fake", reasoning: "off", fastMode: true, executable, timeoutMs: 3_000,
      credentials: { FAKE_API_KEY: credentialMarker } },
    queue: { leaseMs: 1_000, pollMs: 10, maxAttempts: 1, backoffBaseMs: 10, backoffMaxMs: 10 },
    rateLimits: { maxReportBytes: 1_000, senderPerHour: 10, globalPerHour: 10 },
    logging: { level: "error" },
    projects: [{ id: "project", intakeSecrets: ["01".repeat(32)], source: { owner: "owner", name: "repo", installationId: 1, branch: "main" } }],
    reports: { maxBytes: 1_000, senderPerHour: 10, globalPerHour: 10 }, logLevel: "error",
  };
  const logger = new CapturingLogger("debug"); const github = {} as GitHubGateway; const investigator = new PiInvestigator(config, logger);
  let failure: Error | undefined;
  try {
    await investigator.investigate({ projectId: "project", sourceRepository: "owner/source",
      issueRepository: "owner/issues", issueGateway: github, reportId: "report",
      report: { schema: "slopline.report.v1", summary: "Broken", description: reportMarker },
      workspace: { path: workspace, commit, reportId: "report", attempt: 1 } });
  } catch (error) { failure = error as Error; }

  expect(failure?.message).toBe("Pi exited 7");
  const observableOutput = JSON.stringify({ failure: failure?.message, records: logger.records });
  expect(observableOutput).not.toContain(reportMarker);
  expect(observableOutput).not.toContain(credentialMarker);
  expect(logger.records.find((record) => record.event === "pi.stderr")?.fields).toMatchObject({ stderrBytes: expect.any(Number) });
});

test("Pi RPC debug summaries expose stop and tool status without transcript contents", () => {
  const event = {
    type: "message_end",
    message: {
      role: "assistant", stopReason: "stop", errorMessage: undefined,
      content: [{ type: "text", text: "private report details" }, { type: "toolCall", id: "call-1", name: "read_source", arguments: { path: "private/path.ts" } }],
      usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, totalTokens: 125 },
    },
  };
  const summary = summarizePiRpcEvent(event)!;
  expect(summary).toEqual({ rpcEvent: "message_end", role: "assistant", stopReason: "stop", errorMessage: undefined,
    toolNames: ["read_source"], textCharacters: 22, thinkingCharacters: 0,
    usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, reasoning: undefined, totalTokens: 125 } });
  expect(JSON.stringify(summary)).not.toContain("private report details");
  expect(JSON.stringify(summary)).not.toContain("private/path.ts");
});
