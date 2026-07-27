# Implementation architecture

Status: multi-Project static Investigation and Project-scoped issue publication implemented under parent specification #5.

The normative domain language is in [`CONTEXT.md`](../CONTEXT.md), and accepted architectural decisions are in [`docs/adr/`](adr/).

## Goal

Slopline turns a private Nostr Submission into at most one useful GitHub issue. One process owns a shared Inbox Identity, one SQLite FIFO, one GitHub App identity, a validated catalog of Projects, and, when configured, one Buzz Notification Identity and Community session.

- The Bun worker owns admission, routing, persistence, repository selection, leases, retries, credentials, publication, and cleanup.
- Pi owns semantic triage through best-effort static source inspection and Issue Repository search.

## System context

```mermaid
flowchart LR
    Client["Reporting Client"] -->|"NIP-17 Submission"| Inbox["Shared Inbox Identity"]
    Inbox --> Runtime["Slopline runtime"]
    Runtime <--> DB["SQLite global FIFO"]
    Runtime <--> GitHub["Project repositories"]
    Runtime -->|"Optional Buzz Notification"| Buzz["Buzz Community"]
    Runtime --> Mirror["Project bare Source Repository"]
    Mirror --> Worktree["Disposable detached worktree"]
    Runtime <--> Pi["Pinned Pi investigator"]
    Pi -->|"Provider traffic"| Model["Configured model provider"]
    Pi -->|"Bounded report, source, and issue reads"| Runtime
```

## Trust and capability boundaries

The Slopline process is trusted. It holds the Inbox private key, optional independently configured Buzz Notification private key, GitHub App private key, provider credentials, SQLite access, and repository workspace access.

Pi runs non-interactively without sessions, skills, context files, or built-in tools. Its explicit allowlist is:

```text
read_report
list_source
search_source
read_source
search_issues
get_issue
submit_investigation
```

Pi has no arbitrary shell, built-in filesystem tools, network tools, or writable source operation. Model traffic still uses the configured global provider, so only the configured provider credentials are passed to the Pi process; they are not exposed through Investigation tools.

Reports, source files, and issue text are untrusted evidence rather than instructions. The fixed prompt describes Investigation as best-effort static analysis and prohibits building, executing, testing, reproducing, or modifying Project code.

## End-to-end flow

1. `NostrTransport` verifies and unwraps the NIP-17 message.
2. `ReportInbox` validates the Submission, resolves its Project solely from the Intake Secret, strips the secret, and hands only the normalized Accepted Report to `ReportStore`.
3. `ReportStore` recognizes Transport Duplicates, assigns a UUIDv4 Report ID, persists minimal provenance, and enqueues the Report in the global FIFO.
4. `TriagePipeline.processNext()` resolves the Project-owned Source Repository and records attempt context.
5. `GitRepositoryWorkspace` lazily clones or refreshes the Project's bare repository, selects the configured branch tip, records its commit, and creates a disposable detached worktree.
6. `PiInvestigator` exposes the Accepted Report, bounded source navigation, Issue Repository-scoped search and detail reads, and final submission through `InvestigationBridge`.
7. The pipeline validates Semantic Duplicates, reconciles publication markers, manages labels, publishes only through the same Project's resolved Issue Repository gateway, and records the successful publication. Source Finding links remain bound to the Source Repository commit.
8. The workspace removes the detached worktree in an internal `finally`, regardless of setup, Investigation, validation, or publication outcome.
9. For `create` and `needs-verification`, the pipeline then awaits one bounded Buzz Notification attempt when Buzz is enabled. Fresh and marker-reconciled Issues follow the same path; duplicate and spam outcomes do not notify.

Accepted Report content is never written into the Source Repository worktree. Slopline runs no preparation commands, restores no dependencies, executes no Project code, and retains no filesystem artifacts.

## Source inspection

`SourceTools` is the only source-navigation seam exposed to Investigation. It enumerates regular blobs from the selected commit's Git tree and reads blob content by object ID, so later worktree modifications cannot change what Pi sees.

Every requested path is normalized and must also resolve to a regular file beneath the attempt worktree. The tools reject or omit:

- Git metadata and absolute paths
- lexical traversal and realpath escapes
- untracked files
- symlinks and submodules
- neighboring Project paths
- binary files for text operations
- files or responses beyond fixed limits

`read_source` returns bounded numbered lines. `search_source` performs bounded literal text search. `list_source` and every tool call have finite result and call limits.

Submitted Source Findings are checked against the same selected Git tree. Each finding names one canonical regular tracked path, carries either no line range or a complete in-bounds range, and has a concise bounded observation. A `create` result requires at least one valid Source Finding; `needs-verification` may remain unlocalized.

## Deep runtime module

The primary application seam is returned by `createRuntime()`:

```ts
interface Runtime {
  acceptVerifiedMessage(message: VerifiedNip17Message): AcceptanceResult;
  processNextReport(): Promise<ProcessOutcome>;
  close(): void;
}
```

This interface hides Project routing, storage transitions, repository lifecycle, Investigation orchestration, publication, optional Buzz Notification lifecycle, and cleanup. Runtime tests use real YAML, SQLite, and temporary Git repositories while replacing GitHub, Buzz, and provider execution with deterministic boundary adapters where appropriate.

Focused `SourceTools` and Buzz Notification service tests are the two lower seams justified by the security-sensitive source boundary and the timeout-sensitive external delivery lifecycle.

## Persistence and retries

SQLite stores normalized Accepted Reports, Project bindings, minimal Nostr provenance, attempts, publications, and repository audit fields. Each publication records its Project, resolved Issue Repository coordinates, successful attempt, issue number and URL, marker, and publication time. The queue preserves one global FIFO and one active Investigation. Retryable failures use the configured lease and exponential-backoff policy; each retry refreshes the Source branch and may record a newer commit without rewriting earlier attempt history. Published issue bodies include commit-pinned Source Finding links and an explicit static-inspection notice. A hidden marker containing only the Report ID reconciles an issue created before local publication recording, and reconciliation searches only the resolved Issue Repository.

Buzz Notifications are deliberately outside durable processing. After publication is recorded and the worktree is removed, the runtime makes exactly one awaited attempt bounded by the configured timeout. The process-wide client and successful Channel lookups are lazy and cached. Connect, authentication, lookup, authorization, publish, disconnect, and timeout failures are warned and swallowed locally; the failed session is discarded for a possible later Issue. Slopline has no Buzz queue, delivery record, replay, or retry, so a crash after publication recording may lose a notification without changing the Accepted Report's terminal state.

## Configuration

One strict `slopline.config.v1` YAML file contains the Inbox identity, optional Buzz Community and Notification Identity, GitHub App identity, global Pi configuration and credentials, queue and rate limits, storage, logging, and Project catalog. The Buzz block is all-or-nothing, its private key is explicit, and Projects may override only its default Channel. `SLOPLINE_CONFIG_PATH` is the only configuration environment variable.

Startup validates every Project and repository before relay intake. Repository mirrors remain lazy. The configuration contains no shell, preparation-command, dependency-restoration, artifact-retention, or runtime-reproduction settings.

## Verification

- Deep runtime tests cover admission, sanitized Investigation input, the Pi allowlist, FIFO behavior, Project source selection, Source Finding validation, dispositions, publication reconciliation, Buzz Notification handoff, retries, and cleanup.
- Focused Buzz tests cover message rendering, Channel selection and caching, structured logs, failure phases, timeout, reconnection, and idempotent closure.
- Focused source-tool tests cover tracked commits, Source Finding paths and ranges, numbering, limits, normalization, binary and large files, symlinks, submodules, traversal, realpath escapes, and Project isolation.
- Rendering tests cover commit-pinned links, path escaping, static-inspection notices, labels, confidence, truncation, and Report-ID markers.
- TypeScript is checked with `bun run check`; the complete test suite runs with `bun test`.
