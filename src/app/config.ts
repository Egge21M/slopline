import { dirname, join, resolve } from "node:path";
import { SloplineError } from "../shared/errors.ts";
import type { LogLevel } from "../logging/logger.ts";
import { parseSecret } from "../nostr/identity.ts";

export interface SloplineConfig {
  databasePath: string; investigationRoot: string; nostrSecret: Uint8Array; relays: string[];
  github: { appId: number; installationId: number; privateKeyPath: string; owner: string; repo: string; branch: string };
  pi: { provider: string; model: string; thinking: string; fastMode: boolean; executable: string; timeoutMs: number; apiKey?: string; credentialEnv: string[] };
  queue: { leaseMs: number; pollMs: number; maxAttempts: number; backoffBaseMs: number; backoffMaxMs: number };
  reports: { maxBytes: number; senderPerHour: number; globalPerHour: number }; shell: { timeoutMs: number; maxOutputBytes: number };
  preparationCommands: string[]; logLevel: LogLevel;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new SloplineError(`Missing required environment variable ${key}`, "configuration");
  return value;
}
function positiveInt(env: NodeJS.ProcessEnv, key: string, fallback?: number): number {
  const raw = env[key];
  if (!raw && fallback !== undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new SloplineError(`${key} must be a positive integer`, "configuration");
  return value;
}
function boolean(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new SloplineError(`${key} must be true or false`, "configuration");
}
function stringArray(raw: string | undefined, key: string): string[] {
  if (!raw) return [];
  let value: unknown;
  try { value = JSON.parse(raw); } catch (cause) { throw new SloplineError(`${key} must be a JSON string array`, "configuration", { cause }); }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new SloplineError(`${key} must be a JSON string array`, "configuration");
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SloplineConfig {
  const databasePath = resolve(env.SLOPLINE_DATABASE_PATH?.trim() || "work/slopline.sqlite");
  const relays = required(env, "SLOPLINE_NOSTR_RELAYS").split(",").map((v) => v.trim()).filter(Boolean);
  if (relays.length < 1 || relays.length > 3 || relays.some((url) => !/^wss?:\/\//.test(url))) throw new SloplineError("SLOPLINE_NOSTR_RELAYS must contain 1-3 ws(s) URLs", "configuration");
  const logLevel = env.SLOPLINE_LOG_LEVEL ?? "info";
  if (!["debug", "info", "warn", "error"].includes(logLevel)) throw new SloplineError("Invalid SLOPLINE_LOG_LEVEL", "configuration");
  const credentialEnv = (env.SLOPLINE_PI_CREDENTIAL_ENV ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (credentialEnv.some((item) => !/^[A-Z][A-Z0-9_]*$/.test(item))) throw new SloplineError("SLOPLINE_PI_CREDENTIAL_ENV must contain comma-separated environment variable names", "configuration");
  return {
    databasePath, investigationRoot: join(dirname(databasePath), "investigations"),
    nostrSecret: parseSecret(required(env, "SLOPLINE_NOSTR_SECRET")), relays,
    github: { appId: positiveInt(env, "SLOPLINE_GITHUB_APP_ID"), installationId: positiveInt(env, "SLOPLINE_GITHUB_INSTALLATION_ID"),
      privateKeyPath: resolve(required(env, "SLOPLINE_GITHUB_PRIVATE_KEY_PATH")), owner: required(env, "SLOPLINE_GITHUB_OWNER"),
      repo: required(env, "SLOPLINE_GITHUB_REPO"), branch: env.SLOPLINE_GITHUB_BRANCH?.trim() || "main" },
    pi: { provider: required(env, "SLOPLINE_PI_PROVIDER"), model: required(env, "SLOPLINE_PI_MODEL"), thinking: env.SLOPLINE_PI_THINKING?.trim() || "high",
      fastMode: boolean(env, "SLOPLINE_PI_FAST_MODE", false),
      executable: resolve(env.SLOPLINE_PI_EXECUTABLE?.trim() || "node_modules/.bin/pi"), timeoutMs: positiveInt(env, "SLOPLINE_PI_TIMEOUT_MS", 30 * 60_000), apiKey: env.SLOPLINE_PI_API_KEY, credentialEnv },
    queue: { leaseMs: positiveInt(env, "SLOPLINE_LEASE_MS", 30 * 60_000), pollMs: positiveInt(env, "SLOPLINE_POLL_MS", 2_000),
      maxAttempts: positiveInt(env, "SLOPLINE_MAX_ATTEMPTS", 5), backoffBaseMs: positiveInt(env, "SLOPLINE_BACKOFF_BASE_MS", 30_000),
      backoffMaxMs: positiveInt(env, "SLOPLINE_BACKOFF_MAX_MS", 6 * 60 * 60_000) },
    reports: { maxBytes: positiveInt(env, "SLOPLINE_MAX_REPORT_BYTES", 8 * 1024 * 1024),
      senderPerHour: positiveInt(env, "SLOPLINE_SENDER_REPORTS_PER_HOUR", 100), globalPerHour: positiveInt(env, "SLOPLINE_GLOBAL_REPORTS_PER_HOUR", 1_000) },
    shell: { timeoutMs: positiveInt(env, "SLOPLINE_SHELL_TIMEOUT_MS", 10 * 60_000), maxOutputBytes: positiveInt(env, "SLOPLINE_SHELL_MAX_OUTPUT_BYTES", 2 * 1024 * 1024) },
    preparationCommands: stringArray(env.SLOPLINE_PREPARE_COMMANDS, "SLOPLINE_PREPARE_COMMANDS"), logLevel: logLevel as LogLevel,
  };
}
