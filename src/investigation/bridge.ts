import { createServer, type Server, type Socket } from "node:net";
import { rm } from "node:fs/promises";
import type { GitHubGateway } from "../github/github-gateway.ts";
import { validateInvestigationResult, type InvestigationResult } from "./result-schema.ts";

type Request = { id: string; method: string; args: Record<string, unknown> };
type Response = { id: string; result?: unknown; error?: string };

export class InvestigationBridge {
  private server?: Server; result?: InvestigationResult; private searches = 0; private reads = 0;
  constructor(readonly socketPath: string, private readonly github: GitHubGateway) {}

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
    let response: Response;
    try {
      const request = JSON.parse(line) as Request;
      response = { id: request.id, result: await this.dispatch(request) };
    } catch (error) { response = { id: "unknown", error: error instanceof Error ? error.message : String(error) }; }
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
