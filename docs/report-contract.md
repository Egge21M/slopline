# Report contract

Status: implemented MVP contract

Slopline accepts a versioned JSON report inside a NIP-17 private direct message. TypeBox is the executable source for the TypeScript type, JSON Schema export, and runtime validator. Run `bun run schema` to print the machine-readable schema.

## Version 1

```ts
type BugReportV1 = {
  schema: "slopline.report.v1";
  id: string;
  summary: string;
  description: string;

  observedBehavior?: string;
  expectedBehavior?: string;
  reproductionSteps?: string[];

  app?: {
    version?: string;
    build?: string;
    commit?: string;
  };

  environment?: Record<string, string>;
  logs?: string;
  attachmentReferences?: string[];
};
```

### Field semantics

- `schema` selects the wire contract and must exactly match a supported version.
- `id` is a client-generated UUID or ULID. Its uniqueness scope is the sender's Nostr public key.
- `summary` is a short human-readable description suitable for investigation and issue-title drafting.
- `description` is the complete reporter narrative and may be verbose.
- `observedBehavior` and `expectedBehavior` separate what happened from what should have happened when the reporting client has that structure.
- `reproductionSteps` preserves ordered steps without forcing clients to encode them into one string.
- `app` identifies the running application build. It cannot select Slopline's configured repository or revision.
- `environment` carries client-defined runtime facts such as operating system, device, locale, and feature flags.
- `logs` may contain substantial diagnostic text. Verbosity is encouraged when it improves investigation.
- `attachmentReferences` contains references only. Slopline does not fetch them in the MVP.

## Validation

- The decrypted NIP-17 message content must parse as exactly one JSON object.
- Unknown properties are rejected at every object level in v1.
- Required fields are `schema`, `id`, `summary`, and `description`.
- Empty identifiers, summaries, and descriptions are rejected after basic whitespace checks.
- Limits are configurable and designed to reject abusive payloads, not ordinary verbose reports.
- The total decrypted JSON size has a generous default and a hard ceiling. Exact values will be set alongside relay compatibility tests.
- Nested object depth, property count, and array lengths remain bounded even when text fields are generous.
- Validation does not silently coerce mismatched JSON types.

## Identity and deduplication

Slopline records three identities for different purposes:

1. Outer NIP-17 gift-wrap event ID for relay delivery deduplication.
2. Inner message ID for re-delivery and wrapping analysis.
3. `(sender public key, report.id)` for logical report deduplication across retransmission or rewrapping.

The JSON `id` never replaces cryptographic verification of the Nostr envelope. Two different senders may use the same report ID without colliding.

## Storage and agent delivery

- SQLite stores the original decrypted JSON and the normalized validated value.
- The original JSON is never treated as configuration, a command, a path, or an instruction.
- For investigation, Slopline writes the accepted report into the disposable worktree as an input artifact.
- The initial Pi prompt describes the task and points to that artifact rather than embedding an arbitrarily large report.
- Pi may read and search the full artifact from its container shell.

## Evolution

- Breaking changes introduce a new discriminator such as `slopline.report.v2`.
- Existing versions remain separately validated while supported.
- Unsupported versions are recorded as rejected inbound events with a clear reason.
- The generated JSON Schema should be published with reporting-client documentation once the TypeBox definition is implemented.
