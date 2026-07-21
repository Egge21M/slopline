import { expect, test } from "bun:test";
import { renderIssue } from "../src/github/github-gateway.ts";

test("verbose reports produce a bounded issue without losing the marker", () => {
  const issue = renderIssue(
    { schema: "slopline.report.v1", id: "client", summary: "Verbose", description: "x".repeat(500_000), logs: "y".repeat(1_000_000) },
    { schema: "slopline.investigation.v1", disposition: "create", title: "Actionable title", summary: "Summary", analysis: "Analysis", evidence: [], suspectedLocations: [], missingInformation: [], confidence: 0.8 },
    "internal-id", "abc123",
  );
  expect(issue.body.length).toBeLessThanOrEqual(64_000); expect(issue.body).toContain("rendered issue was truncated"); expect(issue.body).toContain("<!-- slopline-report:internal-id -->");
});
