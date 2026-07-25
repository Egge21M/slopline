import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceTools } from "../src/investigation/source-tools.ts";
import { git } from "./support/git.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function fixture(): Promise<{ root: string; commit: string }> {
  const root = await mkdtemp(join(tmpdir(), "slopline-source-tools-")); roots.push(root);
  await git(["init", "--initial-branch=main"], root); await mkdir(join(root, "src"));
  await writeFile(join(root, "src/app.ts"), "alpha\nbeta match\ngamma match\ndelta\n");
  await git(["add", "src/app.ts"], root);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], root);
  return { root, commit: await git(["rev-parse", "HEAD"], root) };
}

async function scopedEscapeFixture(): Promise<{ root: string; commit: string }> {
  const { root } = await fixture(); const outside = await mkdtemp(join(tmpdir(), "slopline-source-outside-")); roots.push(outside);
  await mkdir(join(root, "scope/escape"), { recursive: true });
  await writeFile(join(root, "scope/a.txt"), "match\n"); await writeFile(join(root, "scope/b.txt"), "match\n");
  await writeFile(join(root, "scope/escape/value.txt"), "tracked\n"); await git(["add", "scope"], root);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "scoped escape fixture"], root);
  const commit = await git(["rev-parse", "HEAD"], root);
  await writeFile(join(outside, "value.txt"), "outside\n"); await rm(join(root, "scope/escape"), { recursive: true });
  await symlink(outside, join(root, "scope/escape"));
  return { root, commit };
}

test("navigates bounded regular tracked source at the selected commit", async () => {
  const { root, commit } = await fixture();
  await writeFile(join(root, "src/app.ts"), "modified after commit\n");
  await writeFile(join(root, "src/untracked.ts"), "match\n");
  const source = await SourceTools.create(root, commit, {
    maxListEntries: 10, maxSearchMatches: 1, maxReadLines: 2, maxFileBytes: 1_000, maxOutputBytes: 1_000,
  });

  expect(await source.list({ path: "./src" })).toEqual({ entries: ["src/app.ts"], truncated: false });
  expect(await source.search({ query: "match", path: "src" })).toEqual({
    matches: [{ path: "src/app.ts", line: 2, text: "beta match" }], truncated: true,
  });
  expect(await source.read({ path: "./src/app.ts", startLine: 2, endLine: 4 })).toEqual({
    path: "src/app.ts", startLine: 2, endLine: 3, totalLines: 4,
    content: "2: beta match\n3: gamma match", truncated: true,
  });
});

test("denies source outside regular tracked files and configured bounds", async () => {
  const { root } = await fixture(); const outside = await mkdtemp(join(tmpdir(), "slopline-source-outside-")); roots.push(outside);
  await writeFile(join(root, "binary.bin"), Buffer.from([0, 1, 2]));
  await writeFile(join(root, "large.txt"), "x".repeat(100));
  await mkdir(join(root, "escape")); await writeFile(join(root, "escape/value.txt"), "tracked\n");
  await symlink("../src/app.ts", join(root, "tracked-link"));
  await git(["add", "binary.bin", "large.txt", "escape/value.txt", "tracked-link"], root);
  const head = await git(["rev-parse", "HEAD"], root);
  await git(["update-index", "--add", "--cacheinfo", `160000,${head},vendor/module`], root);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "unsafe fixtures"], root);
  const commit = await git(["rev-parse", "HEAD"], root);
  await writeFile(join(root, "untracked.txt"), "not visible\n");
  await writeFile(join(outside, "value.txt"), "outside\n");
  await rm(join(root, "escape"), { recursive: true }); await symlink(outside, join(root, "escape"));
  const source = await SourceTools.create(root, commit, {
    maxListEntries: 10, maxSearchMatches: 10, maxReadLines: 10, maxFileBytes: 40, maxOutputBytes: 1_000,
  });

  expect(await source.list()).toEqual({ entries: ["binary.bin", "large.txt", "src/app.ts"], truncated: false });
  for (const path of ["untracked.txt", "tracked-link", "vendor/module", "escape/value.txt", "binary.bin", "large.txt"]) {
    await expect(source.read({ path })).rejects.toThrow();
  }
  for (const path of [".git/config", "../neighbor/secret.txt", join(outside, "value.txt"), "C:\\neighbor\\secret.txt"]) {
    await expect(source.read({ path })).rejects.toThrow();
  }
  await expect(source.list({ path: "untracked.txt" })).rejects.toThrow();
  await expect(source.list({ path: "escape/value.txt" })).rejects.toThrow();
  await expect(source.search({ query: "not visible", path: "untracked.txt" })).rejects.toThrow();
  await expect(source.search({ query: "outside", path: "escape/value.txt" })).rejects.toThrow();
  await expect(source.search({ query: "match", path: "binary.bin" })).rejects.toThrow();
  await expect(source.search({ query: "match", path: "large.txt" })).rejects.toThrow();
  expect(await source.search({ query: "outside" })).toEqual({ matches: [], truncated: false });
});

test("validates an explicit list scope before returning truncated output", async () => {
  const { root, commit } = await scopedEscapeFixture();
  const source = await SourceTools.create(root, commit, {
    maxListEntries: 1, maxSearchMatches: 10, maxReadLines: 10, maxFileBytes: 1_000, maxOutputBytes: 1_000,
  });

  await expect(source.list({ path: "scope" })).rejects.toThrow();
});

test("validates an explicit search scope before returning truncated output", async () => {
  const { root, commit } = await scopedEscapeFixture();
  const source = await SourceTools.create(root, commit, {
    maxListEntries: 10, maxSearchMatches: 1, maxReadLines: 10, maxFileBytes: 1_000, maxOutputBytes: 1_000,
  });

  await expect(source.search({ query: "match", path: "scope" })).rejects.toThrow();
});

test("caps total source search output", async () => {
  const { root, commit } = await fixture();
  const source = await SourceTools.create(root, commit, {
    maxListEntries: 10, maxSearchMatches: 10, maxReadLines: 10, maxFileBytes: 1_000, maxOutputBytes: 12,
  });

  expect(await source.search({ query: "match" })).toEqual({
    matches: [{ path: "src/app.ts", line: 2, text: "beta match" }], truncated: true,
  });
});

test("reads an empty regular tracked source file", async () => {
  const { root } = await fixture(); await writeFile(join(root, "empty.txt"), ""); await git(["add", "empty.txt"], root);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "empty fixture"], root);
  const commit = await git(["rev-parse", "HEAD"], root); const source = await SourceTools.create(root, commit);

  expect(await source.read({ path: "empty.txt" })).toEqual({
    path: "empty.txt", startLine: 1, endLine: 0, totalLines: 0, content: "", truncated: false,
  });
});

test("validates Source Findings against the selected commit", async () => {
  const { root } = await fixture();
  await writeFile(join(root, "large.txt"), "large finding content\n".repeat(10)); await git(["add", "large.txt"], root);
  await git(["-c", "user.name=Slopline Test", "-c", "user.email=test@example.com", "commit", "-m", "large finding fixture"], root);
  const commit = await git(["rev-parse", "HEAD"], root);
  await writeFile(join(root, "src/app.ts"), "changed after selection\n");
  await writeFile(join(root, "src/untracked.ts"), "not in the selected commit\n");
  const source = await SourceTools.create(root, commit, {
    maxListEntries: 10, maxSearchMatches: 10, maxReadLines: 10, maxFileBytes: 100, maxOutputBytes: 1_000,
  });

  await expect(source.validateFindings([
    { path: "src/app.ts", observation: "The selected blob contains the matching branch.", startLine: 2, endLine: 3 },
  ])).resolves.toBeUndefined();
  await expect(source.validateFindings([
    { path: "src/untracked.ts", observation: "This file is outside the selected commit." },
  ])).rejects.toThrow("Source Finding path is not an accessible regular tracked file at the selected commit");
  await expect(source.validateFindings([
    { path: "large.txt", observation: "This file exceeds bounded source access.", startLine: 1, endLine: 1 },
  ])).rejects.toThrow("Source Finding file exceeds the validation limit");
});
