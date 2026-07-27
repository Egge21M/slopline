# MVP decisions

Status: historical record superseded by parent specification #5, [`CONTEXT.md`](../CONTEXT.md), and the accepted decisions in [`docs/adr/`](adr/).

This file retains a compact operational summary. Where it differs from an ADR or specification #5, the newer source is authoritative.

## Product and intake

- One Slopline process serves multiple Projects through one Inbox Identity and one global FIFO.
- Reporting Clients send a strict `slopline.submission.v1` envelope containing one Intake Secret and one nested Bug Report.
- The Intake Secret provides coarse admission and selects exactly one Project. It is stripped before persistence or Investigation.
- Slopline assigns the Report ID and recognizes Transport Duplicates only by outer and inner Nostr event IDs.
- SQLite stores normalized Accepted Reports and minimal Nostr provenance, not raw or secret-bearing Submissions.

## Project repositories

- Every Project owns one Source Repository and one resolved Issue Repository; omission of the latter creates a Unified Project.
- Repository ownership is exclusive across Projects.
- One GitHub App identity uses repository-local installation IDs.
- Startup validates the complete Project catalog before relay intake and creates no mirrors.
- Each Project lazily reuses one bare Source Repository and creates a disposable detached worktree for every attempt.
- Every attempt refreshes the configured branch and records its exact selected commit.

## Investigation

- Investigation is best-effort static analysis. Slopline does not build, execute, test, reproduce, or modify Project code.
- Pi receives only bounded `read_report`, `list_source`, `search_source`, `read_source`, scoped issue-reading, and final-submission tools.
- Pi receives no arbitrary shell, built-in filesystem tools, network tools, or writable source operations.
- Accepted Report content is not copied into the Source Repository worktree.
- Source tools expose only regular Git-tracked files at the selected commit and reject Git metadata, untracked files, symlinks, submodules, path escapes, binary text reads, and excessive output.
- Reports, source, and issue text are untrusted evidence rather than instructions.
- Provider credentials are process-wide and passed only as required for the configured provider; Investigation tools do not expose them.
- Worktrees are removed after every attempt and no filesystem artifacts are retained.
- Investigation results use bounded Source Findings with a tracked path, optional valid line range, and concise observation. `create` requires strong localized static evidence; `needs-verification` may omit findings.

## Durable processing

- One active Investigation preserves the global FIFO across Projects.
- Leases, retries, attempt limits, and exponential backoff remain deterministic worker policy.
- A retry may inspect a newer branch tip while earlier attempt commits remain immutable audit history.
- Hidden Report-ID markers reconcile ambiguity after GitHub issue creation.
- Published Source Finding links are pinned to the investigated Source Repository commit, and every issue states that Slopline did not build, execute, test, or reproduce the application.
- Only confirmed Semantic Duplicates and spam are suppressed; uncertain genuine reports use `needs-verification`.
- Optional Buzz Notifications are attempted once after fresh or reconciled Issue publication is durable. They are bounded and best-effort, with no queue, persistence, replay, or retry; failure never changes the Accepted Report's terminal state.

## Configuration and dependencies

- One strict sensitive YAML file at `SLOPLINE_CONFIG_PATH` contains all configuration and credential material.
- Pi provider, model, reasoning, timeout, and credentials are global rather than Project-specific.
- Buzz Community, Notification Identity, default Notification Channel, and timeout are optional and process-wide. A Project may override only the Channel, and the Buzz private key is always explicit rather than inherited from the Inbox Identity.
- `buzz-client` is pinned exactly because its API is pre-1.0; the root `nostr-tools` dependency is aligned with its supported release.
- There are no shell, preparation-command, dependency-restoration, build, runtime-reproduction, or artifact-retention settings.
- Runtime system dependencies are Linux, Bun, Node.js for the pinned Pi release, Git, and CA certificates. Bash and ripgrep are not runtime dependencies.

## Non-goals

- Multiple worker processes sharing one queue
- Project-specific Pi providers or scheduling
- Strong client authentication or reporter authorization
- Reporter-selected repositories or revisions
- Durable Buzz Notification delivery
- Project code execution, dependency installation, deployment access, or code modification
- Arbitrary shell, writable source access, or retained Investigation artifacts
- A report dashboard, manual retry interface, or reporter status replies
