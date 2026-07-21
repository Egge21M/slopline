import { getPublicKey, utils } from "nostr-tools";
import { SloplineError } from "../shared/errors.ts";

export function parseSecret(value: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) throw new SloplineError("Nostr secret must be 32-byte hexadecimal", "configuration");
  return utils.hexToBytes(value);
}

export function identityFromSecret(secret: Uint8Array): { secret: Uint8Array; publicKey: string } {
  return { secret, publicKey: getPublicKey(secret) };
}
