import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { loadConfig, loadConfigFile } from "../src/app/config.ts";

const validConfigYaml = `schema: slopline.config.v1
inbox:
  privateKey: ${"ab".repeat(32)}
  relays: [wss://relay.example]
github:
  appId: 7
  privateKey: fake-private-key
pi:
  provider: fake
  model: deterministic
  reasoning: high
  fastMode: false
  executable: /usr/bin/false
  timeoutMs: 1000
  credentials:
    FAKE_API_KEY: embedded-secret
queue:
  leaseMs: 60000
  pollMs: 10
  maxAttempts: 3
  backoffBaseMs: 100
  backoffMaxMs: 1000
rateLimits:
  maxReportBytes: 10000
  senderPerHour: 100
  globalPerHour: 1000
storage:
  databasePath: data/slopline.sqlite
  investigationRoot: data/investigations
logging:
  level: error
projects:
  - id: public-app
    intakeSecrets: ["${"01".repeat(32)}"]
    source:
      owner: example
      name: public-app
      installationId: 11
    issues:
      owner: example
      name: private-tracker
      installationId: 12
  - id: unified-app
    intakeSecrets: ["${"02".repeat(32)}", "${"03".repeat(32)}"]
    source:
      owner: example
      name: unified-app
      installationId: 13
      branch: trunk
`;

async function loadYaml(yaml: string) {
  const root = await mkdtemp(join(tmpdir(), "slopline-config-case-"));
  try {
    const path = join(root, "slopline.yaml");
    await writeFile(path, yaml);
    return await loadConfigFile(path);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("uses SLOPLINE_CONFIG_PATH as the sole runtime configuration entry point", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-config-entry-"));
  try {
    const path = join(root, "slopline.yaml");
    await writeFile(path, validConfigYaml);
    const config = await loadConfig({
      SLOPLINE_CONFIG_PATH: path,
      SLOPLINE_GITHUB_APP_ID: "this legacy setting must be ignored",
    });

    expect(config.github.appId).toBe(7);
    await expect(loadConfig({})).rejects.toThrow("Missing required environment variable SLOPLINE_CONFIG_PATH");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loads a complete multi-Project catalog from sensitive YAML", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-config-"));
  try {
    const path = join(root, "slopline.yaml");
    await writeFile(path, validConfigYaml);

    const config = await loadConfigFile(path);

    expect(config.schema).toBe("slopline.config.v1");
    expect(config.databasePath).toBe(join(root, "data/slopline.sqlite"));
    expect(config.investigationRoot).toBe(join(root, "data/investigations"));
    expect(config.nostrSecret).toEqual(new Uint8Array(32).fill(0xab));
    expect(config.github).toEqual({ appId: 7, privateKey: "fake-private-key" });
    expect(config.pi.credentials).toEqual({ FAKE_API_KEY: "embedded-secret" });
    expect(config.projects[0]?.issues).toEqual({ owner: "example", name: "private-tracker", installationId: 12 });
    expect(config.projects[1]?.issues).toBeUndefined();
    expect(config.projects[1]?.source.branch).toBe("trunk");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loads an optional process-wide Buzz configuration with per-Project Channel selection", async () => {
  const privateKey = "ab".repeat(32);
  const configured = validConfigYaml
    .replace("github:\n", `buzz:\n  communityUrl: wss://buzz.example\n  privateKey: ${privateKey}\n  channelId: engineering\n  timeoutMs: 30000\ngithub:\n`)
    .replace("  - id: public-app\n", "  - id: public-app\n    buzzChannelId: app-team\n");

  const config = await loadYaml(configured);

  expect(config.buzz).toEqual({ communityUrl: "wss://buzz.example", privateKey, channelId: "engineering", timeoutMs: 30_000 });
  expect(config.buzz?.privateKey).toBe(config.inbox.privateKey);
  expect(config.projects[0]?.buzzChannelId).toBe("app-team");
  expect(config.projects[1]?.buzzChannelId).toBeUndefined();
});

test("rejects incomplete or malformed Buzz configuration and Project overrides without Buzz", async () => {
  const complete = validConfigYaml.replace("github:\n", `buzz:\n  communityUrl: wss://buzz.example\n  privateKey: ${"cd".repeat(32)}\n  channelId: engineering\n  timeoutMs: 30000\ngithub:\n`);
  await expect(loadYaml(complete.replace("  timeoutMs: 30000\n", ""))).rejects.toThrow("Configuration does not match slopline.config.v1");
  await expect(loadYaml(complete.replace("wss://buzz.example", "https://buzz.example"))).rejects.toThrow("Configuration does not match slopline.config.v1");
  await expect(loadYaml(complete.replace("  channelId: engineering", '  channelId: "   "'))).rejects.toThrow("Configuration does not match slopline.config.v1");
  await expect(loadYaml(validConfigYaml.replace("  - id: public-app\n", "  - id: public-app\n    buzzChannelId: app-team\n")))
    .rejects.toThrow("Project Buzz Notification Channel requires process-wide Buzz configuration");
});

test("rejects duplicate Project IDs", async () => {
  const duplicate = validConfigYaml.replace("  - id: unified-app", "  - id: public-app");
  await expect(loadYaml(duplicate)).rejects.toThrow("Duplicate Project id public-app");
});

test("rejects an invalid Project slug", async () => {
  await expect(loadYaml(validConfigYaml.replace("public-app", "Public_App"))).rejects.toThrow("Configuration does not match slopline.config.v1");
});

test("rejects an incorrectly shaped Intake Secret", async () => {
  await expect(loadYaml(validConfigYaml.replace(`"${"01".repeat(32)}"`, '"short"'))).rejects.toThrow("Configuration does not match slopline.config.v1");
});

test("rejects an Intake Secret assigned more than once", async () => {
  const duplicate = validConfigYaml.replace(`"${"03".repeat(32)}"`, `"${"01".repeat(32)}"`);
  await expect(loadYaml(duplicate)).rejects.toThrow("Duplicate Intake Secret");
});

test("rejects Source Repository ownership shared by Projects", async () => {
  const duplicate = validConfigYaml.replace("      name: unified-app\n      installationId: 13", "      name: public-app\n      installationId: 13");
  await expect(loadYaml(duplicate)).rejects.toThrow("Repository example/public-app belongs to more than one Project");
});

test("rejects resolved Issue Repository ownership shared by Projects", async () => {
  const duplicate = validConfigYaml.replace("      name: private-tracker\n      installationId: 12", "      name: unified-app\n      installationId: 12");
  await expect(loadYaml(duplicate)).rejects.toThrow("Repository example/unified-app belongs to more than one Project");
});

test("rejects unknown fields and invalid global settings", async () => {
  await expect(loadYaml(validConfigYaml.replace("schema: slopline.config.v1", "schema: slopline.config.v1\nunknown: true"))).rejects.toThrow("Configuration does not match slopline.config.v1");
  await expect(loadYaml(validConfigYaml.replace("backoffBaseMs: 100", "backoffBaseMs: 2000"))).rejects.toThrow("queue.backoffBaseMs cannot exceed queue.backoffMaxMs");
  await expect(loadYaml(validConfigYaml.replace("FAKE_API_KEY", "invalid-key"))).rejects.toThrow("Configuration does not match slopline.config.v1");
});

test("keeps Issue Repository configuration branch-free", async () => {
  const branch = validConfigYaml.replace("      installationId: 12", "      installationId: 12\n      branch: main");
  await expect(loadYaml(branch)).rejects.toThrow("Configuration does not match slopline.config.v1");
});

test("rejects whitespace in place of required credential material", async () => {
  const blank = validConfigYaml.replace("  privateKey: fake-private-key", '  privateKey: "   "');
  await expect(loadYaml(blank)).rejects.toThrow("Configuration does not match slopline.config.v1");
});

test("rejects an empty Pi credential set", async () => {
  const empty = validConfigYaml.replace("  credentials:\n    FAKE_API_KEY: embedded-secret", "  credentials: {}");
  await expect(loadYaml(empty)).rejects.toThrow("pi.credentials must contain embedded credential material");
});

test("rejects a relay URL without a host", async () => {
  const invalid = validConfigYaml.replace("wss://relay.example", "wss://");
  await expect(loadYaml(invalid)).rejects.toThrow("Invalid Inbox relay URL wss://");
});
