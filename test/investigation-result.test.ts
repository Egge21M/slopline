import { expect, test } from "bun:test";
import { validateInvestigationResult } from "../src/investigation/result-schema.ts";

const base = {
  schema: "slopline.investigation.v1",
  title: "Static triage result",
  summary: "A bounded summary.",
  analysis: "A bounded static analysis.",
  sourceFindings: [],
  missingInformation: [],
  confidence: 0.5,
} as const;

test("Investigation results retain static dispositions and reject legacy free-form evidence", () => {
  expect(validateInvestigationResult({ ...base, disposition: "needs-verification" })).toMatchObject({ disposition: "needs-verification" });
  expect(validateInvestigationResult({ ...base, disposition: "spam" })).toMatchObject({ disposition: "spam" });
  expect(validateInvestigationResult({ ...base, disposition: "duplicate", duplicateIssueNumber: 17, duplicateRationale: "Same failure path." }))
    .toMatchObject({ disposition: "duplicate", duplicateIssueNumber: 17 });
  expect(validateInvestigationResult({ ...base, disposition: "create", sourceFindings: [
    { path: "src/app.ts", observation: "The handler reads an optional value before checking it." },
  ] })).toMatchObject({ disposition: "create" });

  expect(() => validateInvestigationResult({ ...base, disposition: "needs-verification", evidence: [], suspectedLocations: [],
    reproductionHypothesis: "Run the app", artifactPaths: ["/tmp/evidence"] })).toThrow("Pi returned an invalid investigation result");
  expect(() => validateInvestigationResult({ ...base, disposition: "duplicate" })).toThrow("A duplicate result must identify and explain the existing issue");
});
