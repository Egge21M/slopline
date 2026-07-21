import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { generateSecretKey, getPublicKey, utils } from "nostr-tools";
import { SloplineError } from "../shared/errors.ts";

export async function createIdentity(path: string, importedHex?: string): Promise<{ publicKey: string }> {
  try { await stat(path); throw new SloplineError(`Refusing to replace existing Nostr identity at ${path}`, "configuration"); }
  catch (error: any) { if (error instanceof SloplineError) throw error; if (error?.code !== "ENOENT") throw error; }
  const secret = importedHex ? parseSecret(importedHex) : generateSecretKey();
  await mkdir(dirname(path), { recursive: true }); await writeFile(path, `${utils.bytesToHex(secret)}\n`, { mode: 0o600, flag: "wx" }); await chmod(path, 0o600);
  return { publicKey: getPublicKey(secret) };
}

export async function loadIdentity(path: string): Promise<{ secret: Uint8Array; publicKey: string }> {
  const metadata = await stat(path);
  if ((metadata.mode & 0o077) !== 0) throw new SloplineError(`Nostr secret file ${path} must have mode 0600`, "configuration");
  const secret = parseSecret((await readFile(path, "utf8")).trim());
  return { secret, publicKey: getPublicKey(secret) };
}

function parseSecret(value: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) throw new SloplineError("Nostr secret must be 32-byte hexadecimal", "configuration");
  return utils.hexToBytes(value);
}
