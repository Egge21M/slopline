import { createServer, type Server, type Socket } from "node:net";
import { rm } from "node:fs/promises";
import type { GitHubGateway } from "../github/github-gateway.ts";
import { Logger, type LogFields } from "../logging/logger.ts";
import { asError } from "../shared/errors.ts";
import { investigationValidationIssues, validateInvestigationResult, type InvestigationResult } from "./result-schema.ts";

type Request = { id: string; method: string; args: Record<string, unknown> };
type Response = { id: string; result?: unknown; error?: string };

export class InvestigationBridge {
  private server?: Server; result?: InvestigationResult; private searches = 0; private reads = 0;
  constructor(readonly socketPath: string, private readonly github: GitHubGateway, private readonly logger: Logger, private readonly context: LogFields) {}

  async start(): Promise<void> {
    await rm(this.socketPath, { force: true });
    this.server = createServer((socket) => this.handleSocket(socket));
    await new Promise<void>((resolve, reject) => this.server!.once("error", reject).listen(this.socketPath, resolve));
  }
  async stop(): Promise<void> {
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    await rm(this.socketPath, { force: true });
  }
  private handleSocket(socket: Socket): void {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      void this.respond(socket, line);
    });
  }
  private async respond(socket: Socket, line: string): Promise<void> {
    let response: Response; let request: Request | undefined;
    try {
      request = JSON.parse(line) as Request;
      this.logger.log("debug", "pi.bridge_request", { ...this.context, method: request.method, ...summarizeRequest(request) });
      response = { id: request.id, result: await this.dispatch(request) };
      this.logger.log("debug", "pi.bridge_completed", { ...this.context, method: request.method });
    } catch (error) {
      const fields: LogFields = { ...this.context, method: request?.method ?? "unknown", error: asError(error) };
      if (request?.method === "submit_investigation") fields.validationIssues = investigationValidationIssues(request.args.result);
      this.logger.log("debug", "pi.bridge_failed", fields);
      response = { id: request?.id ?? "unknown", error: error instanceof Error ? error.message : String(error) };
    }
    socket.end(`${JSON.stringify(response)}\n`);
  }
  private async dispatch(request: Request): Promise<unknown> {
    if (request.method === "search_issues") {
      if (++this.searches > 50) throw new Error("GitHub issue search limit reached for this attempt");
      return this.github.searchIssues(String(request.args.query ?? "").slice(0, 1_000), request.args.state as any);
    }
    if (request.method === "get_issue") {
      if (++this.reads > 100) throw new Error("GitHub issue read limit reached for this attempt");
      return this.github.getIssue(Number(request.args.number));
    }
    if (request.method === "submit_investigation") {
      if (this.result) throw new Error("An investigation result has already been submitted");
      this.result = validateInvestigationResult(request.args.result); return { accepted: true };
    }
    throw new Error(`Unknown bridge method ${request.method}`);
  }
}

function summarizeRequest(request: Request): LogFields {
  if (request.method === "shell") return { commandLength: String(request.args.command ?? "").length, timeoutMs: request.args.timeoutMs };
  if (request.method === "search_issues") return { queryLength: String(request.args.query ?? "").length, state: request.args.state };
  if (request.method === "get_issue") return { issueNumber: request.args.number };
  if (request.method !== "submit_investigation") return {};
  const result = request.args.result && typeof request.args.result === "object" ? request.args.result as Record<string, unknown> : {};
  return {
    disposition: result.disposition,
    submittedFields: Object.keys(result).sort(),
    evidenceCount: Array.isArray(result.evidence) ? result.evidence.length : undefined,
    suspectedLocationCount: Array.isArray(result.suspectedLocations) ? result.suspectedLocations.length : undefined,
    missingInformationCount: Array.isArray(result.missingInformation) ? result.missingInformation.length : undefined,
    artifactCount: Array.isArray(result.artifactPaths) ? result.artifactPaths.length : undefined,
  };
}
