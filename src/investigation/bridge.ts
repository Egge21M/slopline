import { createServer, type Server, type Socket } from "node:net";
import { rm } from "node:fs/promises";
import type { GitHubGateway } from "../github/github-gateway.ts";
import type { BugReportV1 } from "../inbox/report-schema.ts";
import { Logger, type LogFields } from "../logging/logger.ts";
import { asError } from "../shared/errors.ts";
import { investigationValidationIssues, validateInvestigationAgainstSource, type InvestigationResult } from "./result-schema.ts";
import type { SourceTools } from "./source-tools.ts";
import { summarizeInvestigationToolArguments } from "./tool-summary.ts";

type Request = { id: string; method: string; args: Record<string, unknown> };
type Response = { id: string; result?: unknown; error?: string };

export class InvestigationBridge {
  private server?: Server; result?: InvestigationResult; private searches = 0; private reads = 0; private sourceCalls = 0; private reportReads = 0;
  constructor(readonly socketPath: string, private readonly github: GitHubGateway, private readonly source: SourceTools,
    private readonly report: { projectId: string; reportId: string; sourceRepository: string; commit: string; attempt: number; report: BugReportV1 },
    private readonly logger: Logger, private readonly context: LogFields) {}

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
      const repositoryRole = repositoryRoleFor(request.method);
      this.logger.log("debug", "pi.bridge_request", { ...this.context, method: request.method,
        ...(repositoryRole ? { repositoryRole } : {}), ...summarizeRequest(request) });
      response = { id: request.id, result: await this.dispatch(request) };
      this.logger.log("debug", "pi.bridge_completed", { ...this.context, method: request.method,
        ...(repositoryRole ? { repositoryRole } : {}) });
    } catch (error) {
      const method = request?.method ?? "unknown"; const repositoryRole = repositoryRoleFor(method);
      const fields: LogFields = { ...this.context, method, ...(repositoryRole ? { repositoryRole } : {}), error: asError(error) };
      if (request?.method === "submit_investigation") fields.validationIssues = investigationValidationIssues(request.args.result);
      this.logger.log("debug", "pi.bridge_failed", fields);
      response = { id: request?.id ?? "unknown", error: error instanceof Error ? error.message : String(error) };
    }
    socket.end(`${JSON.stringify(response)}\n`);
  }
  private async dispatch(request: Request): Promise<unknown> {
    if (request.method === "read_report") {
      if (++this.reportReads > 10) throw new Error("Accepted Report read limit reached for this attempt");
      return this.report;
    }
    if (["list_source", "search_source", "read_source"].includes(request.method) && ++this.sourceCalls > 200) {
      throw new Error("Source tool call limit reached for this attempt");
    }
    if (request.method === "list_source") return this.source.list({ path: optionalString(request.args.path) });
    if (request.method === "search_source") {
      return this.source.search({ query: String(request.args.query ?? ""), path: optionalString(request.args.path) });
    }
    if (request.method === "read_source") {
      return this.source.read({ path: String(request.args.path ?? ""), startLine: optionalNumber(request.args.startLine), endLine: optionalNumber(request.args.endLine) });
    }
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
      this.result = await validateInvestigationAgainstSource(request.args.result, this.source); return { accepted: true };
    }
    throw new Error(`Unknown bridge method ${request.method}`);
  }
}

function summarizeRequest(request: Request): LogFields {
  const summary = summarizeInvestigationToolArguments(request.method, request.args);
  if (request.method !== "submit_investigation") return summary;
  const result = request.args.result && typeof request.args.result === "object" ? request.args.result as Record<string, unknown> : {};
  return {
    ...summary,
    sourceFindingCount: Array.isArray(result.sourceFindings) ? result.sourceFindings.length : undefined,
    missingInformationCount: Array.isArray(result.missingInformation) ? result.missingInformation.length : undefined,
  };
}

function optionalString(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function optionalNumber(value: unknown): number | undefined { return typeof value === "number" ? value : undefined; }
function repositoryRoleFor(method: string): "source" | "issue" | undefined {
  if (["list_source", "search_source", "read_source"].includes(method)) return "source";
  if (["search_issues", "get_issue"].includes(method)) return "issue";
  return undefined;
}
