import { dirname, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { SloplineError } from "../shared/errors.ts";
import type { LogLevel } from "../logging/logger.ts";
import { parseSecret } from "../nostr/identity.ts";

const strict = { additionalProperties: false } as const;
const PositiveInteger = Type.Integer({ minimum: 1 });
const NonBlank = Type.String({ minLength: 1, pattern: "\\S" });
const ProjectId = Type.String({ minLength: 1, maxLength: 63, pattern: "^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$" });
const IntakeSecret = Type.String({ pattern: "^[0-9a-f]{64}$" });
const RepositoryFields = {
  owner: Type.String({ minLength: 1, maxLength: 39, pattern: "^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$" }),
  name: Type.String({ minLength: 1, maxLength: 100, pattern: "^[A-Za-z0-9_.-]+$" }),
  installationId: PositiveInteger,
};
const SourceRepositorySchema = Type.Object({
  ...RepositoryFields,
  branch: Type.Optional(Type.String({ minLength: 1, pattern: "^\\S(?:.*\\S)?$" })),
}, strict);
const IssueRepositorySchema = Type.Object(RepositoryFields, strict);
const BuzzSchema = Type.Object({
  communityUrl: Type.String({ pattern: "^wss?://" }),
  privateKey: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  channelId: NonBlank,
  timeoutMs: PositiveInteger,
}, strict);
const ConfigFileSchema = Type.Object({
  schema: Type.Literal("slopline.config.v1"),
  inbox: Type.Object({
    privateKey: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    relays: Type.Array(Type.String({ pattern: "^wss?://" }), { minItems: 1, maxItems: 3 }),
  }, strict),
  buzz: Type.Optional(BuzzSchema),
  github: Type.Object({ appId: PositiveInteger, privateKey: NonBlank }, strict),
  pi: Type.Object({
    provider: NonBlank, model: NonBlank, reasoning: NonBlank,
    fastMode: Type.Boolean(), executable: NonBlank, timeoutMs: PositiveInteger,
    credentials: Type.Record(Type.String(), NonBlank),
  }, strict),
  queue: Type.Object({
    leaseMs: PositiveInteger, pollMs: PositiveInteger, maxAttempts: PositiveInteger,
    backoffBaseMs: PositiveInteger, backoffMaxMs: PositiveInteger,
  }, strict),
  rateLimits: Type.Object({ maxReportBytes: PositiveInteger, senderPerHour: PositiveInteger, globalPerHour: PositiveInteger }, strict),
  storage: Type.Object({ databasePath: NonBlank, investigationRoot: NonBlank }, strict),
  logging: Type.Object({ level: Type.Union([Type.Literal("debug"), Type.Literal("info"), Type.Literal("warn"), Type.Literal("error")]) }, strict),
  projects: Type.Array(Type.Object({
    id: ProjectId,
    buzzChannelId: Type.Optional(NonBlank),
    intakeSecrets: Type.Array(IntakeSecret, { minItems: 1 }),
    source: SourceRepositorySchema,
    issues: Type.Optional(IssueRepositorySchema),
  }, strict), { minItems: 1 }),
}, strict);
type ParsedConfigFile = Static<typeof ConfigFileSchema>;

export type RepositoryConfig = ParsedConfigFile["projects"][number]["source"];
export type ProjectConfig = ParsedConfigFile["projects"][number];
export interface SloplineConfig extends Omit<ParsedConfigFile, "inbox" | "storage"> {
  inbox: ParsedConfigFile["inbox"];
  storage: ParsedConfigFile["storage"];
  databasePath: string;
  investigationRoot: string;
  nostrSecret: Uint8Array;
  relays: string[];
  reports: { maxBytes: number; senderPerHour: number; globalPerHour: number };
  logLevel: LogLevel;
}

export async function loadConfigFile(path: string): Promise<SloplineConfig> {
  const absolutePath = resolve(path);
  let value: unknown;
  try {
    value = Bun.YAML.parse(await readFile(absolutePath, "utf8"));
  } catch (cause) {
    throw new SloplineError(`Could not parse Slopline configuration at ${absolutePath}`, "configuration", { cause });
  }
  if (!Value.Check(ConfigFileSchema, value)) throw new SloplineError("Configuration does not match slopline.config.v1", "configuration");
  const parsed = value as ParsedConfigFile;
  for (const relay of parsed.inbox.relays) {
    let url: URL;
    try { url = new URL(relay); }
    catch { throw new SloplineError(`Invalid Inbox relay URL ${relay}`, "configuration"); }
    if (!["ws:", "wss:"].includes(url.protocol) || !url.hostname) throw new SloplineError(`Invalid Inbox relay URL ${relay}`, "configuration");
  }
  if (new Set(parsed.inbox.relays).size !== parsed.inbox.relays.length) throw new SloplineError("Inbox relay URLs must be unique", "configuration");
  if (parsed.buzz) {
    let url: URL;
    try { url = new URL(parsed.buzz.communityUrl); }
    catch { throw new SloplineError(`Invalid Buzz Community URL ${parsed.buzz.communityUrl}`, "configuration"); }
    if (!["ws:", "wss:"].includes(url.protocol) || !url.hostname) {
      throw new SloplineError(`Invalid Buzz Community URL ${parsed.buzz.communityUrl}`, "configuration");
    }
  }
  const projectIds = new Set<string>();
  const intakeSecrets = new Set<string>();
  const repositoryOwners = new Map<string, string>();
  for (const project of parsed.projects) {
    if (project.buzzChannelId && !parsed.buzz) {
      throw new SloplineError("Project Buzz Notification Channel requires process-wide Buzz configuration", "configuration");
    }
    if (projectIds.has(project.id)) throw new SloplineError(`Duplicate Project id ${project.id}`, "configuration");
    projectIds.add(project.id);
    for (const secret of project.intakeSecrets) {
      if (intakeSecrets.has(secret)) throw new SloplineError("Duplicate Intake Secret", "configuration");
      intakeSecrets.add(secret);
    }
    for (const repository of [project.source, project.issues ?? project.source]) {
      const key = `${repository.owner}/${repository.name}`.toLowerCase();
      const existingProject = repositoryOwners.get(key);
      if (existingProject && existingProject !== project.id) {
        throw new SloplineError(`Repository ${repository.owner}/${repository.name} belongs to more than one Project`, "configuration");
      }
      repositoryOwners.set(key, project.id);
    }
  }
  if (parsed.queue.backoffBaseMs > parsed.queue.backoffMaxMs) {
    throw new SloplineError("queue.backoffBaseMs cannot exceed queue.backoffMaxMs", "configuration");
  }
  const credentialNames = Object.keys(parsed.pi.credentials);
  if (!credentialNames.length) throw new SloplineError("pi.credentials must contain embedded credential material", "configuration");
  if (credentialNames.some((name) => !/^[A-Z][A-Z0-9_]*$/.test(name))) {
    throw new SloplineError("Configuration does not match slopline.config.v1", "configuration");
  }
  const base = dirname(absolutePath);
  return {
    ...parsed,
    databasePath: resolve(base, parsed.storage.databasePath),
    investigationRoot: resolve(base, parsed.storage.investigationRoot),
    nostrSecret: parseSecret(parsed.inbox.privateKey),
    relays: [...parsed.inbox.relays],
    reports: { maxBytes: parsed.rateLimits.maxReportBytes, senderPerHour: parsed.rateLimits.senderPerHour, globalPerHour: parsed.rateLimits.globalPerHour },
    logLevel: parsed.logging.level,
  };
}

export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<SloplineConfig> {
  const path = env.SLOPLINE_CONFIG_PATH?.trim();
  if (!path) throw new SloplineError("Missing required environment variable SLOPLINE_CONFIG_PATH", "configuration");
  return loadConfigFile(path);
}
