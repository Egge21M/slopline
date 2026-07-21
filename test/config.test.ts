import { expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../src/app/config.ts";

const requiredEnv: NodeJS.ProcessEnv = {
  SLOPLINE_NOSTR_SECRET: "ab".repeat(32),
  SLOPLINE_NOSTR_RELAYS: "wss://relay.example",
  SLOPLINE_GITHUB_APP_ID: "1",
  SLOPLINE_GITHUB_INSTALLATION_ID: "2",
  SLOPLINE_GITHUB_PRIVATE_KEY_PATH: "github-app.pem",
  SLOPLINE_GITHUB_OWNER: "owner",
  SLOPLINE_GITHUB_REPO: "repo",
  SLOPLINE_PI_PROVIDER: "provider",
  SLOPLINE_PI_MODEL: "model",
};

test("uses one default data location for the database and investigation files", () => {
  const config = loadConfig(requiredEnv);

  expect(config.databasePath).toBe(resolve("work/slopline.sqlite"));
  expect(config.investigationRoot).toBe(resolve("work/investigations"));
  expect(config.nostrSecret).toEqual(new Uint8Array(32).fill(0xab));
});

test("derives the investigation root from an overridden database path", () => {
  const databasePath = resolve("custom/data.sqlite");
  const config = loadConfig({ ...requiredEnv, SLOPLINE_DATABASE_PATH: databasePath });

  expect(config.databasePath).toBe(databasePath);
  expect(config.investigationRoot).toBe(join(dirname(databasePath), "investigations"));
});

test("configures Pi fast mode as an opt-in boolean", () => {
  expect(loadConfig(requiredEnv).pi.fastMode).toBeFalse();
  expect(loadConfig({ ...requiredEnv, SLOPLINE_PI_FAST_MODE: "true" }).pi.fastMode).toBeTrue();
  expect(() => loadConfig({ ...requiredEnv, SLOPLINE_PI_FAST_MODE: "yes" })).toThrow("SLOPLINE_PI_FAST_MODE must be true or false");
});

test("rejects a Nostr secret that is not 32-byte hexadecimal", () => {
  expect(() => loadConfig({ ...requiredEnv, SLOPLINE_NOSTR_SECRET: "not-hex" })).toThrow("Nostr secret must be 32-byte hexadecimal");
});
