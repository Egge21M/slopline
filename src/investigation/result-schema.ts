import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { SloplineError } from "../shared/errors.ts";

const strict = { additionalProperties: false } as const;
export const SourceFindingSchema = Type.Object({
  path: Type.String({ minLength: 1, maxLength: 2_000 }),
  startLine: Type.Optional(Type.Integer({ minimum: 1 })),
  endLine: Type.Optional(Type.Integer({ minimum: 1 })),
  observation: Type.String({ minLength: 1, maxLength: 2_000, pattern: "\\S" }),
}, strict);
export type SourceFinding = Static<typeof SourceFindingSchema>;
export const InvestigationResultV1Schema = Type.Object({
  schema: Type.Literal("slopline.investigation.v1"),
  disposition: Type.Union([Type.Literal("create"), Type.Literal("needs-verification"), Type.Literal("duplicate"), Type.Literal("spam")]),
  title: Type.String({ minLength: 1, maxLength: 256 }), summary: Type.String({ minLength: 1, maxLength: 100_000 }),
  analysis: Type.String({ minLength: 1, maxLength: 500_000 }), sourceFindings: Type.Array(SourceFindingSchema, { maxItems: 20 }),
  missingInformation: Type.Array(Type.String({ maxLength: 20_000 }), { maxItems: 100 }), confidence: Type.Number({ minimum: 0, maximum: 1 }),
  duplicateIssueNumber: Type.Optional(Type.Integer({ minimum: 1 })), duplicateRationale: Type.Optional(Type.String({ maxLength: 100_000 })),
}, { ...strict, $id: "InvestigationResultV1" });
export type InvestigationResult = Static<typeof InvestigationResultV1Schema>;
export interface SourceFindingValidator { validateFindings(findings: readonly SourceFinding[]): Promise<void> }
export type SourceFindingValidatorProvider = SourceFindingValidator | (() => Promise<SourceFindingValidator>);

export interface InvestigationValidationIssue { path: string; message: string }

export function investigationValidationIssues(value: unknown): InvestigationValidationIssue[] {
  return [...Value.Errors(InvestigationResultV1Schema, value)].slice(0, 20).map((issue) => ({
    path: issue.instancePath || "/",
    message: issue.message,
  }));
}

export function validateInvestigationResult(value: unknown): InvestigationResult {
  if (!Value.Check(InvestigationResultV1Schema, value)) throw new SloplineError("Pi returned an invalid investigation result", "terminal");
  if (value.disposition === "create" && value.sourceFindings.length === 0) {
    throw new SloplineError("A create result must include strong localized static evidence", "terminal");
  }
  if (value.disposition === "duplicate" && (!value.duplicateIssueNumber || !value.duplicateRationale)) throw new SloplineError("A duplicate result must identify and explain the existing issue", "terminal");
  return value;
}

export async function validateInvestigationAgainstSource(value: unknown, source: SourceFindingValidatorProvider): Promise<InvestigationResult> {
  const result = validateInvestigationResult(value);
  if (result.sourceFindings.length) {
    const validator = typeof source === "function" ? await source() : source;
    await validator.validateFindings(result.sourceFindings);
  }
  return result;
}
