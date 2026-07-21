import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { executeContainerShell } from "../src/investigation/container-shell.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

test("container shell is deliberately not filesystem sandboxed", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-shell-")); dirs.push(root); const workspace = join(root, "workspace"); await mkdir(workspace); await writeFile(join(root, "outside.txt"), "container-visible");
  const result = await executeContainerShell({ command: "cat ../outside.txt", workspace, timeoutMs: 1_000, maxOutputBytes: 10_000 });
  expect(result.code).toBe(0); expect(result.output.trim()).toBe("container-visible"); expect(result.timedOut).toBeFalse();
});

test("container shell still bounds wall time and captured output", async () => {
  const root = await mkdtemp(join(tmpdir(), "slopline-shell-")); dirs.push(root);
  const noisy = await executeContainerShell({ command: "printf '%0200d' 0", workspace: root, timeoutMs: 1_000, maxOutputBytes: 40 });
  expect(noisy.truncated).toBeTrue(); expect(Buffer.byteLength(noisy.output)).toBeLessThan(100);
  const slow = await executeContainerShell({ command: "sleep 10", workspace: root, timeoutMs: 50, maxOutputBytes: 100 });
  expect(slow.timedOut).toBeTrue();
});
