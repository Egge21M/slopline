import { asError } from "../shared/errors.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;
const ranks: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const sensitiveKeys = new Set(["secret", "intakesecret", "privatekey", "token", "authorization", "apikey", "payload", "report", "content", "decryptedcontent", "originaljson", "normalizedjson", "rawouter"]);

function sanitize(value: unknown, key = ""): unknown {
  if (sensitiveKeys.has(key.replace(/[^a-z]/gi, "").toLowerCase())) return "[redacted]";
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (Array.isArray(value)) return value.map((item) => sanitize(item));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitize(v, k)]));
  return value;
}

export class Logger {
  constructor(private readonly minimum: LogLevel = "info") {}
  log(level: LogLevel, event: string, fields: LogFields = {}): void {
    if (ranks[level] < ranks[this.minimum]) return;
    const output = JSON.stringify(sanitize({ timestamp: new Date().toISOString(), level, event, ...fields }));
    (level === "error" || level === "warn" ? console.error : console.log)(output);
  }
  error(event: string, error: unknown, fields: LogFields = {}): void {
    this.log("error", event, { ...fields, error: asError(error) });
  }
}
