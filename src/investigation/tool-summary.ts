import type { LogFields } from "../logging/logger.ts";

export function summarizeInvestigationToolArguments(toolName: string, value: unknown): LogFields {
  const args = record(value);
  if (toolName === "read_report") return {};
  if (toolName === "list_source") return { pathLength: String(args.path ?? "").length };
  if (toolName === "search_source") return { queryLength: String(args.query ?? "").length, pathLength: String(args.path ?? "").length };
  if (toolName === "read_source") return { pathLength: String(args.path ?? "").length, startLine: args.startLine, endLine: args.endLine };
  if (toolName === "search_issues") return { queryLength: String(args.query ?? "").length, state: args.state };
  if (toolName === "get_issue") return { issueNumber: args.number };
  if (toolName !== "submit_investigation") return { argumentFields: Object.keys(args).sort() };
  const result = record(args.result);
  return { disposition: result.disposition, submittedFields: Object.keys(result).sort() };
}

function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" ? value as Record<string, any> : {};
}
