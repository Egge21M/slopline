import { describe, expect, test } from "bun:test";
import { parseBugReport } from "../src/inbox/report-schema.ts";

const valid = { schema: "slopline.report.v1", id: "01JTEST", summary: "Crashes on save", description: "The application exits while saving." };

describe("BugReportV1", () => {
  test("accepts a verbose structured report", () => {
    const report = parseBugReport(JSON.stringify({ ...valid, logs: "x".repeat(100_000), environment: { os: "Linux" } }), 1_000_000);
    expect(report.summary).toBe(valid.summary);
  });
  test("rejects unknown fields, blanks, and oversized payloads", () => {
    expect(() => parseBugReport(JSON.stringify({ ...valid, surprise: true }), 10_000)).toThrow();
    expect(() => parseBugReport(JSON.stringify({ ...valid, summary: " " }), 10_000)).toThrow();
    expect(() => parseBugReport(JSON.stringify(valid), 5)).toThrow();
  });
});
