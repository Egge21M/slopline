import { describe, expect, test } from "bun:test";
import { parseSubmission } from "../src/inbox/report-schema.ts";

const report = { schema: "slopline.report.v1", summary: "Crashes on save", description: "The application exits while saving." } as const;
const valid = { schema: "slopline.submission.v1", intakeSecret: "01".repeat(32), report } as const;

describe("SubmissionV1", () => {
  test("is emitted by the executable schema command", async () => {
    const proc = Bun.spawn(["bun", "run", "schema"], { cwd: new URL("..", import.meta.url).pathname, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(exitCode, stderr).toBe(0);
    const schema = JSON.parse(stdout);
    expect(schema.$id).toBe("SubmissionV1");
    expect(Object.keys(schema.properties)).toEqual(["schema", "intakeSecret", "report"]);
    expect(schema.properties.report.properties.id).toBeUndefined();
  });

  test("accepts an Intake Secret and a verbose nested Bug Report", () => {
    const submission = parseSubmission(JSON.stringify({
      ...valid,
      report: { ...report, logs: "x".repeat(100_000), environment: { os: "Linux" } },
    }), 1_000_000);
    expect(submission.report.summary).toBe(report.summary);
  });

  test("rejects client Report IDs, unknown fields throughout, blanks, and oversized payloads", () => {
    expect(() => parseSubmission(JSON.stringify({ ...valid, projectId: "client-selected" }), 10_000)).toThrow();
    expect(() => parseSubmission(JSON.stringify({ ...valid, report: { ...report, id: "client-selected" } }), 10_000)).toThrow();
    expect(() => parseSubmission(JSON.stringify({ ...valid, report: { ...report, app: { version: "1", surprise: true } } }), 10_000)).toThrow();
    expect(() => parseSubmission(JSON.stringify({ ...valid, report: { ...report, summary: " " } }), 10_000)).toThrow();
    expect(() => parseSubmission(JSON.stringify(valid), 5)).toThrow();
  });
});
