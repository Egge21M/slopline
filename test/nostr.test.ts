import { expect, test } from "bun:test";
import { generateSecretKey, getPublicKey, nip17 } from "nostr-tools";
import { unwrapNip17 } from "../src/nostr/transport.ts";

test("verifies and unwraps a NIP-17 Submission", () => {
  const recipientSecret = generateSecretKey(); const senderSecret = generateSecretKey();
  const identity = { secret: recipientSecret, publicKey: getPublicKey(recipientSecret) };
  const content = JSON.stringify({
    schema: "slopline.submission.v1", intakeSecret: "01".repeat(32),
    report: { schema: "slopline.report.v1", summary: "broken", description: "details" },
  });
  const gift = nip17.wrapEvent(senderSecret, { publicKey: identity.publicKey }, content);
  const message = unwrapNip17(gift, identity);
  expect(message.sender).toBe(getPublicKey(senderSecret)); expect(message.content).toBe(content); expect(message.innerId).toHaveLength(64);
});

test("rejects a tampered gift wrap", () => {
  const secret = generateSecretKey(); const identity = { secret, publicKey: getPublicKey(secret) };
  const gift = nip17.wrapEvent(generateSecretKey(), { publicKey: identity.publicKey }, "{}");
  expect(() => unwrapNip17({ ...gift, content: `${gift.content}x` }, identity)).toThrow();
});
