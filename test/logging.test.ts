import { expect, test } from "bun:test";
import { Logger } from "../src/logging/logger.ts";

test("structured logs redact secrets but retain correlation ids", () => {
  const lines: string[] = []; const original = console.log; console.log = (line) => lines.push(String(line));
  try { new Logger("info").log("info", "test", { reportId: "internal-id", token: "secret", intakeSecret: "01".repeat(32), content: "private report" }); }
  finally { console.log = original; }
  const record = JSON.parse(lines[0]!); expect(record.reportId).toBe("internal-id"); expect(record.token).toBe("[redacted]"); expect(record.content).toBe("[redacted]");
  expect(record.intakeSecret).toBe("[redacted]");
});
