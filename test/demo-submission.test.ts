import { expect, test } from "bun:test";
import { createSubmission, type BugReportV1 as DemoBugReport, type SubmissionV1 as DemoSubmission } from "../demo/src/lib/submission.ts";
import type { BugReportV1, SubmissionV1 } from "../src/inbox/report-schema.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type BugReportContractParity = Assert<Equal<DemoBugReport, BugReportV1>>;
type SubmissionContractParity = Assert<Equal<DemoSubmission, SubmissionV1>>;
const contractParity: [BugReportContractParity, SubmissionContractParity] = [true, true];

test("demo emits the production Submission contract", () => {
  const intakeSecret = "01".repeat(32);
  expect(createSubmission({ schema: "slopline.report.v1", summary: "Broken", description: "Details" }, intakeSecret)).toEqual({
    schema: "slopline.submission.v1",
    intakeSecret,
    report: { schema: "slopline.report.v1", summary: "Broken", description: "Details" },
  });
});
