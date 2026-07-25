import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, win32 } from "node:path";
import { SloplineError } from "../shared/errors.ts";
import type { SourceFinding } from "./result-schema.ts";

export interface SourceToolLimits {
  maxListEntries: number;
  maxSearchMatches: number;
  maxReadLines: number;
  maxFileBytes: number;
  maxOutputBytes: number;
}

export const sourceToolLimits: SourceToolLimits = {
  maxListEntries: 1_000,
  maxSearchMatches: 100,
  maxReadLines: 400,
  maxFileBytes: 1_048_576,
  maxOutputBytes: 262_144,
};

interface TrackedFile { path: string; oid: string; size: number }

export class SourceTools {
  private constructor(private readonly root: string, private readonly rootRealPath: string,
    private readonly files: Map<string, TrackedFile>, private readonly limits: SourceToolLimits) {}

  static async create(root: string, commit: string, limits: SourceToolLimits = sourceToolLimits): Promise<SourceTools> {
    const rootRealPath = await realpath(root);
    const tree = await git(root, ["ls-tree", "-r", "-z", "-l", commit]);
    const files = new Map<string, TrackedFile>();
    for (const entry of tree.toString("utf8").split("\0")) {
      if (!entry) continue;
      const match = /^(\d{6}) blob ([0-9a-f]+)\s+(\d+)\t([\s\S]+)$/.exec(entry);
      if (!match || (match[1] !== "100644" && match[1] !== "100755")) continue;
      const path = match[4]!;
      try {
        if (normalizePath(path, false) !== path) continue;
      } catch { continue; }
      files.set(path, { path, oid: match[2]!, size: Number(match[3]) });
    }
    return new SourceTools(resolve(root), rootRealPath, files, limits);
  }

  async list(input: { path?: string } = {}): Promise<{ entries: string[]; truncated: boolean }> {
    const prefix = normalizePath(input.path ?? "", true);
    const candidates = this.filesUnder(prefix);
    if (prefix) await this.assertAccessible(candidates);
    const entries: string[] = [];
    for (const file of candidates) {
      if (!prefix && !(await this.isAccessible(file.path))) continue;
      if (entries.length === this.limits.maxListEntries) return { entries, truncated: true };
      entries.push(file.path);
    }
    return { entries, truncated: false };
  }

  async search(input: { query: string; path?: string }): Promise<{ matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }> {
    if (!input.query || Buffer.byteLength(input.query) > 1_000) throw new SloplineError("Source search query must contain 1 to 1000 bytes", "terminal");
    const prefix = normalizePath(input.path ?? "", true); const candidates = this.filesUnder(prefix);
    const scoped = prefix !== ""; const rejectDeniedScope = (message: string): void => {
      if (scoped) throw new SloplineError(message, "terminal");
    };
    const matches: Array<{ path: string; line: number; text: string }> = []; let outputBytes = 0; let truncated = false;
    for (const file of candidates) {
      if (file.size > this.limits.maxFileBytes) { rejectDeniedScope("Source file exceeds the search limit"); continue; }
      if (!(await this.isAccessible(file.path))) { rejectDeniedScope("Source path is not an accessible regular tracked file"); continue; }
      const content = await this.content(file);
      if (isBinary(content)) { rejectDeniedScope("Binary source files cannot be searched"); continue; }
      if (truncated) continue;
      const lines = sourceLines(content.toString("utf8"));
      for (let index = 0; index < lines.length; index += 1) {
        if (!lines[index]!.includes(input.query)) continue;
        if (matches.length === this.limits.maxSearchMatches) {
          if (!scoped) return { matches, truncated: true };
          truncated = true; break;
        }
        const lineBytes = Buffer.byteLength(lines[index]!);
        if (matches.length && outputBytes + lineBytes > this.limits.maxOutputBytes) {
          if (!scoped) return { matches, truncated: true };
          truncated = true; break;
        }
        const text = boundLine(lines[index]!, this.limits.maxOutputBytes - outputBytes);
        matches.push({ path: file.path, line: index + 1, text }); outputBytes += Buffer.byteLength(text);
        if (Buffer.byteLength(text) < lineBytes) {
          if (!scoped) return { matches, truncated: true };
          truncated = true; break;
        }
      }
    }
    return { matches, truncated };
  }

  async read(input: { path: string; startLine?: number; endLine?: number }): Promise<{
    path: string; startLine: number; endLine: number; totalLines: number; content: string; truncated: boolean;
  }> {
    const path = normalizePath(input.path, false); const file = this.files.get(path);
    if (!file || !(await this.isAccessible(path))) throw new SloplineError("Source path is not an accessible regular tracked file", "terminal");
    if (file.size > this.limits.maxFileBytes) throw new SloplineError("Source file exceeds the read limit", "terminal");
    const content = await this.content(file); if (isBinary(content)) throw new SloplineError("Binary source files cannot be read", "terminal");
    const lines = sourceLines(content.toString("utf8"));
    const requestedStart = input.startLine ?? 1;
    if (!Number.isInteger(requestedStart) || requestedStart < 1) throw new SloplineError("Source line range is invalid", "terminal");
    if (!lines.length) {
      if (input.endLine !== undefined && (!Number.isInteger(input.endLine) || input.endLine < requestedStart)) {
        throw new SloplineError("Source line range is invalid", "terminal");
      }
      return { path, startLine: requestedStart, endLine: requestedStart - 1, totalLines: 0, content: "", truncated: false };
    }
    const requestedEnd = input.endLine ?? lines.length;
    if (!Number.isInteger(requestedEnd) || requestedEnd < requestedStart) {
      throw new SloplineError("Source line range is invalid", "terminal");
    }
    const startLine = Math.min(requestedStart, Math.max(lines.length, 1));
    const endLine = Math.min(requestedEnd, lines.length, startLine + this.limits.maxReadLines - 1);
    const numbered: string[] = []; let bytes = 0; let outputTruncated = false;
    for (let line = startLine; line <= endLine; line += 1) {
      const rendered = `${line}: ${lines[line - 1] ?? ""}`; const addition = Buffer.byteLength(rendered) + (numbered.length ? 1 : 0);
      if (bytes + addition > this.limits.maxOutputBytes) { outputTruncated = true; break; }
      numbered.push(rendered); bytes += addition;
    }
    const actualEnd = numbered.length ? startLine + numbered.length - 1 : startLine - 1;
    return { path, startLine, endLine: actualEnd, totalLines: lines.length, content: numbered.join("\n"),
      truncated: outputTruncated || actualEnd < requestedEnd };
  }

  async validateFindings(findings: readonly SourceFinding[]): Promise<void> {
    for (const finding of findings) {
      const path = normalizePath(finding.path, false); const file = this.files.get(path);
      if (path !== finding.path || !file || !(await this.isAccessible(path))) {
        throw new SloplineError("Source Finding path is not an accessible regular tracked file at the selected commit", "terminal");
      }
      if (file.size > this.limits.maxFileBytes) {
        throw new SloplineError("Source Finding file exceeds the validation limit", "terminal");
      }
      const hasStart = finding.startLine !== undefined; const hasEnd = finding.endLine !== undefined;
      if (hasStart !== hasEnd || (hasStart && finding.endLine! < finding.startLine!)) {
        throw new SloplineError("Source Finding line range is invalid", "terminal");
      }
      if (!hasStart) continue;
      const content = await this.content(file);
      if (isBinary(content) || finding.endLine! > sourceLines(content.toString("utf8")).length) {
        throw new SloplineError("Source Finding line range is outside the selected commit", "terminal");
      }
    }
  }

  private async content(file: TrackedFile): Promise<Buffer> { return git(this.root, ["cat-file", "blob", file.oid]); }

  private async assertAccessible(files: TrackedFile[]): Promise<void> {
    for (const file of files) {
      if (!(await this.isAccessible(file.path))) {
        throw new SloplineError("Source path is not an accessible regular tracked file", "terminal");
      }
    }
  }

  private filesUnder(prefix: string): TrackedFile[] {
    const candidates = [...this.files.values()].filter((file) => withinPrefix(file.path, prefix)).sort((a, b) => a.path.localeCompare(b.path));
    if (prefix && !candidates.length) throw new SloplineError("Source path is not tracked at the selected commit", "terminal");
    return candidates;
  }

  private async isAccessible(path: string): Promise<boolean> {
    try {
      const candidate = resolve(this.root, path); const info = await lstat(candidate);
      if (!info.isFile() || info.isSymbolicLink()) return false;
      const actual = await realpath(candidate); const rel = relative(this.rootRealPath, actual);
      return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`);
    } catch { return false; }
  }
}

function normalizePath(value: string, allowEmpty: boolean): string {
  if (value.includes("\0") || isAbsolute(value) || win32.isAbsolute(value)) throw new SloplineError("Absolute source paths are not allowed", "terminal");
  const segments: string[] = [];
  for (const segment of value.replaceAll("\\", "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") throw new SloplineError("Source path traversal is not allowed", "terminal");
    if (segment.toLowerCase() === ".git") throw new SloplineError("Git metadata is not accessible", "terminal");
    segments.push(segment);
  }
  const normalized = segments.join("/");
  if (!allowEmpty && !normalized) throw new SloplineError("A source file path is required", "terminal");
  return normalized;
}

function withinPrefix(path: string, prefix: string): boolean { return !prefix || path === prefix || path.startsWith(`${prefix}/`); }
function isBinary(content: Buffer): boolean { return content.includes(0); }
function sourceLines(content: string): string[] { return content.endsWith("\n") ? content.slice(0, -1).split("\n") : content ? content.split("\n") : []; }
function boundLine(line: string, maxBytes: number): string {
  if (Buffer.byteLength(line) <= maxBytes) return line;
  return Buffer.from(line).subarray(0, Math.max(0, maxBytes - 3)).toString("utf8") + "...";
}

async function git(cwd: string, args: string[]): Promise<Buffer> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new SloplineError(`git failed (${code}): ${stderr.slice(-4_000)}`, "retryable");
  return Buffer.from(stdout);
}
