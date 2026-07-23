# Submission contract

Status: implemented multi-Project intake contract

Slopline accepts a versioned Submission inside a verified NIP-17 private direct message. TypeBox is the executable source for the TypeScript types, JSON Schema output, and runtime validation. Run `bun run schema` to print the machine-readable Submission schema.

## Version 1

```ts
type SubmissionV1 = {
  schema: "slopline.submission.v1";
  intakeSecret: string;
  report: BugReportV1;
};

type BugReportV1 = {
  schema: "slopline.report.v1";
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

Every object is strict: unknown properties are rejected. `intakeSecret` is exactly 32 random bytes encoded as 64 lowercase hexadecimal characters. It is both the admission credential and Project selector; a Reporting Client sends neither a Project ID nor a Report ID.

## Admission and identity

After Nostr verification, Slopline uses the Intake Secret to resolve one configured Project. Unknown or malformed secrets are silently dropped before persistence. A recognized secret with an invalid nested Bug Report is rejected without enqueueing and produces only a bounded Project-level validation diagnostic.

At the routing seam Slopline removes the Intake Secret, assigns a local UUIDv4 Report ID, and creates an Accepted Report. Several active Intake Secrets may resolve to the same Project during rotation.

Outer and inner Nostr event IDs identify Transport Duplicates. Distinct events remain distinct Accepted Reports even when their senders or report content match; Semantic Duplicate analysis belongs to the investigator.

## Validation and storage

- Required Bug Report fields are `schema`, `summary`, and `description`; summaries and descriptions cannot be blank.
- Field sizes, object sizes, property counts, and array lengths are bounded without coercing mismatched JSON types.
- SQLite stores the Project ID, normalized Bug Report, locally assigned Report ID, and only the outer event ID, inner event ID, sender public key, sender-created timestamp, and Slopline-received timestamp.
- Slopline does not retain the Intake Secret, decrypted Submission, raw encrypted event, formatting-preserving report copy, or rejection record.
- The configured sender and global hourly limits apply across every Project in the process.

Breaking changes use a new top-level discriminator. Direct `slopline.report.v1` messages are unsupported rather than accepted through a compatibility path.
