import { expect, test } from "bun:test";
import { buildIssueSearchQuery } from "../src/github/github-gateway.ts";

test("confines issue search to the resolved Issue Repository and GitHub issues", () => {
  const repository = { owner: "example", name: "private-issues", installationId: 12 };
  expect(buildIssueSearchQuery(repository, "save crash", "open")).toBe("save crash repo:example/private-issues is:issue is:open");
  expect(buildIssueSearchQuery(repository, "x".repeat(1_100), "all")).toBe(`${"x".repeat(1_000)} repo:example/private-issues is:issue`);
  for (const query of ["repo:attacker/leak", "org:attacker", "user:attacker", "is:pr", "type:pr", "crash OR secret"]) {
    expect(() => buildIssueSearchQuery(repository, query, "all")).toThrow("cannot override the configured repository or resource type");
  }
  expect(() => buildIssueSearchQuery(repository, "crash", "pr" as "open")).toThrow("state must be open, closed, or all");
});
