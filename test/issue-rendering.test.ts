import { expect, test } from "bun:test";
import { renderIssue } from "../src/github/github-gateway.ts";

test("Source Findings link to the inspected Source Repository commit", () => {
  const issue = renderIssue(
    { schema: "slopline.report.v1", summary: "Save fails", description: "Saving closes the editor." },
    {
      schema: "slopline.investigation.v1", disposition: "create", title: "Save reads an absent draft", summary: "Static inspection found an unsafe access.",
      analysis: "The save path dereferences an optional draft.", sourceFindings: [{ path: "src/editor/[draft] view.ts", startLine: 12, endLine: 14,
        observation: "The save handler reads `draft.value` before checking whether the draft exists." },
      { path: "docs/design (current).md", observation: "The documented invariant requires a draft guard." }], missingInformation: [], confidence: 0.9,
    },
    "report-id", "0123456789abcdef", { owner: "example", name: "editor" },
  );

  expect(issue.body).toContain("[src/editor/\\[draft\\] view.ts](https://github.com/example/editor/blob/0123456789abcdef/src/editor/%5Bdraft%5D%20view.ts#L12-L14)");
  expect(issue.body).toContain("[docs/design (current).md](https://github.com/example/editor/blob/0123456789abcdef/docs/design%20%28current%29.md)");
  expect(issue.body).toContain("Slopline performed static source inspection and did not build, execute, test, or reproduce the application.");
  expect(issue.body).toContain("Investigated commit: `0123456789abcdef`");
  expect(issue.labels).toEqual([]);
});

test("verbose reports produce a bounded issue without losing the marker", () => {
  const issue = renderIssue(
    { schema: "slopline.report.v1", summary: "Verbose", description: "x".repeat(500_000), logs: "y".repeat(1_000_000) },
    { schema: "slopline.investigation.v1", disposition: "create", title: "Actionable title", summary: "Summary", analysis: "Analysis",
      sourceFindings: [{ path: "src/app.ts", observation: "A static observation." }], missingInformation: [], confidence: 0.8 },
    "internal-id", "abc123", { owner: "example", name: "app" },
  );
  expect(issue.body.length).toBeLessThanOrEqual(64_000); expect(issue.body).toContain("rendered issue was truncated");
  expect(issue.body).toContain("Slopline performed static source inspection and did not build, execute, test, or reproduce the application.");
  expect(issue.body).toContain("[src/app.ts](https://github.com/example/app/blob/abc123/src/app.ts)");
  expect(issue.body).toContain("Investigated commit: `abc123`"); expect(issue.body).toContain("Confidence: 80%");
  expect(issue.marker).toBe("slopline-report:internal-id"); expect(issue.body).toContain("<!-- slopline-report:internal-id -->");
});
