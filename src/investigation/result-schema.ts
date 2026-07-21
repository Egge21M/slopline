import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { SloplineError } from "../shared/errors.ts";

const strict = { additionalProperties: false } as const;
const EvidenceSchema = Type.Object({ claim: Type.String({ minLength: 1, maxLength: 20_000 }), source: Type.Optional(Type.String({ maxLength: 2_000 })) }, strict);
export const InvestigationResultV1Schema = Type.Object({
  schema: Type.Literal("slopline.investigation.v1"),
  disposition: Type.Union([Type.Literal("create"), Type.Literal("needs-verification"), Type.Literal("duplicate"), Type.Literal("spam")]),
  title: Type.String({ minLength: 1, maxLength: 256 }), summary: Type.String({ minLength: 1, maxLength: 100_000 }),
  analysis: Type.String({ minLength: 1, maxLength: 500_000 }), evidence: Type.Array(EvidenceSchema, { maxItems: 100 }),
  suspectedLocations: Type.Array(Type.String({ maxLength: 2_000 }), { maxItems: 100 }),
  reproductionHypothesis: Type.Optional(Type.String({ maxLength: 100_000 })),
  missingInformation: Type.Array(Type.String({ maxLength: 20_000 }), { maxItems: 100 }), confidence: Type.Number({ minimum: 0, maximum: 1 }),
  duplicateIssueNumber: Type.Optional(Type.Integer({ minimum: 1 })), duplicateRationale: Type.Optional(Type.String({ maxLength: 100_000 })),
  artifactPaths: Type.Optional(Type.Array(Type.String({ maxLength: 2_000 }), { maxItems: 100 })),
}, { ...strict, $id: "InvestigationResultV1" });
export type InvestigationResult = Static<typeof InvestigationResultV1Schema>;

export interface InvestigationValidationIssue { path: string; message: string }

export function investigationValidationIssues(value: unknown): InvestigationValidationIssue[] {
  return [...Value.Errors(InvestigationResultV1Schema, value)].slice(0, 20).map((issue) => ({
    path: issue.instancePath || "/",
    message: issue.message,
  }));
}

export function validateInvestigationResult(value: unknown): InvestigationResult {
  if (!Value.Check(InvestigationResultV1Schema, value)) throw new SloplineError("Pi returned an invalid investigation result", "terminal");
  if (value.disposition === "duplicate" && (!value.duplicateIssueNumber || !value.duplicateRationale)) throw new SloplineError("A duplicate result must identify and explain the existing issue", "terminal");
  return value;
}
