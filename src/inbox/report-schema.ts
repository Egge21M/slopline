import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { SloplineError } from "../shared/errors.ts";

const strict = { additionalProperties: false } as const;
export const INTAKE_SECRET_PATTERN = /^[0-9a-f]{64}$/;
export const BugReportV1Schema = Type.Object({
  schema: Type.Literal("slopline.report.v1"),
  summary: Type.String({ minLength: 1, maxLength: 500 }),
  description: Type.String({ minLength: 1, maxLength: 1_000_000 }),
  observedBehavior: Type.Optional(Type.String({ maxLength: 500_000 })),
  expectedBehavior: Type.Optional(Type.String({ maxLength: 500_000 })),
  reproductionSteps: Type.Optional(Type.Array(Type.String({ maxLength: 50_000 }), { maxItems: 200 })),
  app: Type.Optional(Type.Object({
    version: Type.Optional(Type.String({ maxLength: 200 })), build: Type.Optional(Type.String({ maxLength: 200 })),
    commit: Type.Optional(Type.String({ maxLength: 200 })),
  }, strict)),
  environment: Type.Optional(Type.Record(Type.String({ maxLength: 200 }), Type.String({ maxLength: 50_000 }), { maxProperties: 200 })),
  logs: Type.Optional(Type.String({ maxLength: 4_000_000 })),
  attachmentReferences: Type.Optional(Type.Array(Type.String({ maxLength: 2_000 }), { maxItems: 100 })),
}, { ...strict, $id: "BugReportV1" });
export type BugReportV1 = Static<typeof BugReportV1Schema>;

export const SubmissionV1Schema = Type.Object({
  schema: Type.Literal("slopline.submission.v1"),
  intakeSecret: Type.String({ pattern: INTAKE_SECRET_PATTERN.source }),
  report: BugReportV1Schema,
}, { ...strict, $id: "SubmissionV1" });
export type SubmissionV1 = Static<typeof SubmissionV1Schema>;

export function parseSubmission(content: string, maxBytes: number): SubmissionV1 {
  if (Buffer.byteLength(content, "utf8") > maxBytes) throw new SloplineError(`Submission exceeds the ${maxBytes} byte limit`, "validation");
  let value: unknown;
  try { value = JSON.parse(content); } catch (cause) { throw new SloplineError("Submission content is not valid JSON", "validation", { cause }); }
  if (!Value.Check(SubmissionV1Schema, value)) throw new SloplineError("Submission does not match slopline.submission.v1", "validation");
  if (!value.report.summary.trim() || !value.report.description.trim()) throw new SloplineError("Report summary and description cannot be blank", "validation");
  return value;
}
