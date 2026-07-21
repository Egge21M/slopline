import { expect, test } from "bun:test";
import { enableOpenAIFastMode } from "../src/investigation/provider-request.ts";

test("enables priority processing for OpenAI provider requests", () => {
  const payload = { model: "gpt-5.4", input: [], service_tier: "default" };

  expect(enableOpenAIFastMode(payload, "openai", true)).toEqual({ ...payload, service_tier: "priority" });
  expect(payload.service_tier).toBe("default");
});

test("leaves disabled, non-OpenAI, and malformed provider payloads unchanged", () => {
  expect(enableOpenAIFastMode({ model: "gpt-5.4" }, "openai", false)).toBeUndefined();
  expect(enableOpenAIFastMode({ model: "claude-sonnet-4-5" }, "anthropic", true)).toBeUndefined();
  expect(enableOpenAIFastMode(null, "openai", true)).toBeUndefined();
  expect(enableOpenAIFastMode([], "openai", true)).toBeUndefined();
});
