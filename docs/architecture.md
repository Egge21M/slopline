# Implementation architecture

Status: multi-Project intake implemented; Investigation architecture changes continue under parent specification #5

See [MVP decisions](mvp-decisions.md) for the complete decision record and [Report contract](report-contract.md) for the wire envelope.

## Goal

Slopline turns an encrypted Nostr Submission into at most one useful GitHub issue. It combines a durable, deterministic Bun worker with a capable Pi investigator:

- Bun owns receipt, validation, persistence, leases, retries, credentials, publication, and idempotency.
- Pi owns semantic triage: understanding reports, exploring code, running experiments, finding duplicates, and recommending issue content.

The design gives Pi broad investigative capability while keeping GitHub writes and queue transitions in deterministic worker code. The Docker container is the isolation boundary for model-controlled shell execution.

## System context

```mermaid
flowchart LR
    Client["Reporting Client"] -->|"NIP-17 Submission"| Relays["Shared Inbox Identity relays"]
    Relays --> Worker["Slopline Bun worker"]
    Worker <--> DB["SQLite inbox and queue"]
    Worker <--> GitHub["Configured Project repositories"]
    Worker --> Mirror["Persistent bare Git mirror"]
    Mirror --> Worktree["Disposable report worktree"]
    Worker <--> Pi["Pinned Pi investigator"]
    Pi -->|"Model traffic"| Model["Configured model provider"]
    Pi -->|"Scoped issue reads"| Worker
    Pi -->|"Direct container shell"| Worktree
```

One deployment owns one Inbox Identity, one SQLite database and global FIFO, one GitHub App identity, and a validated catalog of Projects.

## Runtime processes and trust

### Slopline worker

The Bun process is trusted orchestration code. It holds or can obtain:

- The Nostr private key
- The GitHub App private key and short-lived installation tokens
- SQLite write access
- Network access to Nostr relays and GitHub
- Permission to maintain the repository mirror and worktrees

It never executes commands derived directly from report fields.

### Pi investigator

Pi runs as a pinned, non-interactive process without a persistent session. It receives:

- A fixed Slopline system prompt
- The report ID and location of the report artifact
- The disposable worktree path and investigated commit
- Scoped GitHub issue-read tools
- A direct Bash shell starting in the investigation workspace
- A schema-validated final-submission tool

Pi needs network access to the configured model provider. It is not deliberately given the Nostr key, GitHub App token, SQLite interface, or external write tools. With no process-level sandbox, however, operators must assume agent-controlled commands can discover any file, environment, process, or network destination reachable inside the container. The configured model provider will necessarily receive report and source context selected during investigation; deployments must choose a provider appropriate for their private-code policy.

### Container shell

All model-directed filesystem and command execution goes through a Slopline-owned Pi extension that starts Bash directly in the disposable worktree.

The shell:

- Has a real Bash environment and may freely modify the disposable worktree.
- Can access the container filesystem and network.
- Receives a minimal child environment, although that is not a security boundary against a shell running in the same container.
- Has a wall-clock timeout and captured-output ceiling.
- Is discarded with the worktree after the configured retention period.

Pi is not given separate built-in `read`, `write`, `edit`, or `bash` tools. It uses ordinary commands such as `cat`, `rg`, `find`, build tools, and tests through the container-shell tool. Docker must run as a non-root user with minimal mounts and deployment-owned network/resource policy.

## End-to-end flow

```mermaid
sequenceDiagram
    participant Client as "Reporting client"
    participant Relay as "Nostr relays"
    participant Inbox as "ReportInbox"
    participant Store as "SQLite ReportStore"
    participant Repo as "RepositoryWorkspace"
    participant Pi as "Pi Investigator"
    participant GH as "GitHubGateway"

    Client->>Relay: NIP-17 Submission
    Relay->>Inbox: kind:1059 gift wrap
    Inbox->>Inbox: verify, unwrap, admit, route, validate
    Inbox->>Store: persist sanitized Accepted Report
    Store->>Repo: claim report and prepare worktree
    Repo-->>Store: worktree and commit SHA
    Store->>Pi: start investigation
    Pi->>GH: search_issues / get_issue
    GH-->>Pi: scoped issue data
    Pi->>Repo: container shell commands
    Pi-->>Store: structured InvestigationResult
    Store->>Store: validate result and select transition
    Store->>GH: reconcile marker and create issue
    GH-->>Store: issue number and URL
    Store->>Store: record terminal outcome
```

### 1. Receive and unwrap

`NostrTransport` subscribes to each configured inbox relay for NIP-17 `kind:1059` events addressed to Slopline. It supports NIP-42 relay authentication when required.

For each delivery it verifies and unwraps the NIP-59 gift wrap, decrypts the NIP-44 payload, verifies that the seal author matches the inner message author, confirms the recipient, and passes a verified message to `ReportInbox`.

Relay cursors persist per relay. Reconnects query from the last successful timestamp with an overlap window because replay is safer than loss.

### 2. Persist and validate

`ReportInbox.accept()` parses the strict `slopline.submission.v1` envelope, uses its Intake Secret to resolve exactly one Project, validates the nested `slopline.report.v1` Bug Report, and removes the Intake Secret at the routing seam. Unknown or malformed secrets are silently dropped. Admitted invalid reports produce only bounded Project-level diagnostics.

The store applies process-wide sender and global rate limits, recognizes Transport Duplicates by outer or inner Nostr event ID, assigns a local UUIDv4 Report ID, and atomically enqueues one normalized Accepted Report. Rejections, raw encrypted events, decrypted Submissions, and formatting-preserving report copies are not retained.

### 3. Claim and prepare

`TriagePipeline.processNext()` claims one due report with an expiring lease and moves it to `investigating`.

`RepositoryWorkspace.prepare()` then:

1. Mints a short-lived GitHub App installation token in the worker.
2. Clones or fetches the configured default branch into a persistent bare mirror.
3. Records the selected commit SHA.
4. Creates a disposable writable worktree for the report attempt.
5. Writes the full accepted report as an input artifact.
6. Optionally restores locked dependencies through trusted, locally configured preparation commands.

No report field can change the repository, revision, preparation command, or destination path.

### 4. Investigate

`Investigator.investigate()` starts Pi and gives it a small interface with high leverage. Pi can:

- Use a real shell in the worktree with the container's filesystem and network access.
- Read, search, build, test, and make disposable experimental edits.
- Formulate multiple GitHub searches through `search_issues`.
- Fetch promising issue bodies, labels, comments, and metadata through `get_issue`.
- Compare reports semantically using symptoms, environment, reproduction details, suspected code, and existing issue context.
- Submit one structured result.

Duplicate analysis lives entirely inside this module. The worker does not implement a second regex, embedding, or heuristic matcher.

### 5. Validate and publish

The pipeline validates the submitted `InvestigationResult`. It checks structural requirements, allowed dispositions, confidence bounds, evidence shape, and whether a referenced duplicate exists in the configured repository. It does not attempt to reproduce Pi's semantic judgment.

Possible outcomes:

- `create`: render and create a normal issue.
- `needs-verification`: render and create an issue with explicit unknowns and the corresponding label.
- `duplicate`: record the existing issue and move to `suppressed`.
- `spam`: record the rationale and move to `suppressed`.

Only the worker can call GitHub write operations.

### 6. Reconcile and finish

Every issue includes a hidden marker derived from Slopline's internal report ID. Before creation or retry, `IssuePublisher` searches for that marker. If GitHub created an issue before a timeout or crash, Slopline records the existing issue instead of creating another.

The worker stores the terminal state, issue or duplicate reference, selected artifacts, timings, attempt metadata, Pi/model versions, and investigated commit.

## Module design

### `ReportInbox`

```ts
interface ReportInbox {
  accept(message: VerifiedNip17Message): Promise<AcceptanceResult>;
}
```

This deep module hides receipt deduplication, schema versioning, normalization, rate decisions, and the atomic receipt-to-queue transaction.

### `TriagePipeline`

```ts
interface TriagePipeline {
  processNext(signal?: AbortSignal): Promise<ProcessOutcome>;
}
```

This is the worker's main orchestration interface. Callers do not coordinate leases, worktrees, attempts, retries, Pi lifecycle, or publication transitions.

### `Investigator`

```ts
interface Investigator {
  investigate(input: InvestigationInput): Promise<InvestigationResult>;
}
```

The production adapter owns Pi RPC lifecycle, its fixed resources and tools, GitHub read-tool bridging, container-shell execution, and final structured submission. A scripted adapter supplies fixed results in pipeline tests.

`InvestigationResult` includes:

- Recommended disposition
- Issue title and body sections
- Evidence and diagnostic results
- Suspected source locations
- Reproduction hypothesis
- Missing information
- Confidence
- Duplicate issue number and comparison rationale when applicable

### `RepositoryWorkspace`

```ts
interface RepositoryWorkspace {
  prepare(reportId: string, attempt: number): Promise<PreparedWorkspace>;
  retainEvidence(workspace: PreparedWorkspace, selection: ArtifactSelection): Promise<void>;
  dispose(workspace: PreparedWorkspace): Promise<void>;
}
```

The module hides Git mirror maintenance, per-attempt worktree creation, trusted preparation, input artifact writing, cleanup, and evidence retention.

### External seams

- `NostrTransport` handles relay connections, NIP-17/NIP-44/NIP-59 processing, NIP-42 authentication, and `kind:10050` publication.
- `ReportStore` handles SQLite transactions, relay cursors, receipts, queue leasing, attempts, and terminal records.
- `GitHubGateway` exposes credentialed repository fetch support plus issue read and write operations. Pi can reach only a read-only projection of this interface.
- `Clock` and `BackoffPolicy` make leases and retries deterministic in tests.

The composition root is the only place that constructs production adapters and distributes credentials.

## GitHub tool projection

Pi receives purpose-built read tools, not a token or general GitHub client:

```ts
search_issues({ query, state?, labels?, cursor? })
get_issue({ number })
submit_investigation({ result })
```

The worker forces the configured owner/repository, caps queries and results, rate-limits calls, and returns only issue data required for triage. GitHub issue text and comments are untrusted context and are labeled as such in the agent instructions.

The write-capable `IssuePublisher` is not projected into Pi.

## Report and investigation schemas

The wire and Investigation schemas are authored with TypeBox and compiled for runtime validation:

- `SubmissionV1` validates the NIP-17 JSON payload and exports the Reporting Client JSON Schema; its nested `BugReportV1` has no client-chosen Report ID.
- `InvestigationResultV1` defines Pi's final submission tool and the only value accepted back into the publication pipeline.

Verbose reports are accepted within configurable abuse-prevention ceilings. Large reports live as worktree artifacts so Pi can inspect their full content on demand without making the initial prompt unnecessarily large.

## Persistence model

SQLite runs in WAL mode with migrations applied at startup. The initial schema should include:

- `relay_cursors`: relay URL, last successfully persisted timestamp, and update time.
- `reports`: monotonic FIFO order, local Report ID, Project ID, normalized Bug Report, minimal Nostr provenance, queue state, attempt count, next attempt, lease, suppression reason, and terminal error.
- `attempts`: report ID, attempt number, start/end times, repository commit, Pi/provider/model versions, outcome, and diagnostic metadata.
- `publications`: unique report ID, GitHub issue number/URL, marker, and publication time.

Unique constraints enforce outer and inner Nostr Transport Duplicate keys plus one publication record per Report.

## Queue state machine

```mermaid
stateDiagram-v2
    [*] --> received: valid unique report persisted
    received --> investigating: worker acquires lease
    investigating --> issue_created: issue reference persisted
    investigating --> suppressed: confirmed duplicate or spam
    investigating --> received: retryable failure or expired lease
    investigating --> failed: terminal failure
    issue_created --> [*]
    suppressed --> [*]
    failed --> [*]
```

Retry metadata lives alongside `received`. A report reaches `failed` only after a non-retryable error or the configured attempt limit. Uncertainty produces `needs-verification`, not `suppressed`.

## GitHub authentication

Slopline authenticates as a GitHub App installation with permissions limited to:

- Metadata: read
- Contents: read
- Issues: read/write

The App is installed only on the configured repository. The worker mints short-lived installation tokens, uses them for REST requests and HTTPS Git fetches, and never persists a token in a remote URL or Git configuration.

## Nostr identity and relay lifecycle

`slopline run` startup:

1. Loads the configured Nostr secret and derives the static public identity.
2. Initializes and migrates SQLite.
3. Validates the GitHub App installation and repository access.
4. Publishes the configured NIP-17 `kind:10050` inbox-relay list.
5. Starts the relay subscriptions and triage loop.

Startup also validates the relay list, repository mirror, work root, Pi version, and mandatory provider/model selection. Invalid configuration fails closed before the worker accepts reports.

## Logging and operation

The MVP emits structured JSON logs to standard output/error. Each lifecycle event includes relevant correlation fields such as:

- Event name and severity
- Internal report ID and sender-safe identifier
- Queue transition and attempt
- Relay or GitHub operation
- Commit, Pi version, provider, and model
- Duration and retry classification
- Sanitized error type and message

Logs do not include credentials or decrypted report bodies by default. The MVP has automatic retries but no report inspection/retry/debugging CLI or web dashboard. Direct SQLite inspection is an operator escape hatch until those interfaces are justified.

## Configuration

Deployment-owned configuration includes:

- Nostr secret-file path and 1–3 inbox relay URLs
- GitHub App ID, installation ID, private-key path, owner/repository, and default branch
- SQLite path and Slopline work root
- Mandatory Pi provider, model, and thinking/runtime settings
- Retry, lease, rate, retention, and generous report-size limits
- Shell timeout and captured-output budget
- Optional trusted repository preparation commands
- Structured log level

Secrets are referenced by path or injected into the narrow process that needs them. They are never stored in SQLite or copied into report worktrees.

## Suggested source layout

```text
src/
  app/                 # composition root, initialization, worker lifecycle
  inbox/               # ReportInbox and report schema normalization
  triage/              # TriagePipeline, policy, issue rendering
  investigation/       # Pi adapter, tool bridge, result schema
  repository/          # mirror, worktrees, preparation, artifact retention
  nostr/               # NIP-17 transport and identity lifecycle
  github/              # GitHub App auth, read tools, publication
  storage/             # SQLite ReportStore and migrations
  logging/             # structured log records and redaction
  shared/              # small shared types, clock, error taxonomy
```

Dependencies point inward toward domain types and interfaces. Pi-specific types remain inside the investigation adapter.

## Verification strategy

- Unit-test TypeBox schemas, normalization, queue policy, backoff, redaction, issue rendering, and marker reconciliation.
- Test `ReportInbox` through its interface against real SQLite in temporary databases.
- Test `TriagePipeline.processNext()` with scripted Pi, GitHub, and clock adapters, including crashes at every state transition.
- Contract-test NIP-17 unwrap/verification and relay replay from recorded fixtures.
- Contract-test GitHub search/read projection, installation-token refresh, issue rendering, and create-timeout reconciliation.
- Test the container-shell adapter for process cleanup, timeouts, output limits, and its minimal child environment.
- Run Pi integration tests with a fake model/provider and deterministic tool calls; paid provider tests are opt-in.
- Include prompt injection in reports, source files, issue bodies, and comments; duplicate deliveries; rewrapped reports; verbose payloads; malicious logs; and partial GitHub failures.

## Delivery sequence

1. Scaffold the source layout, validated configuration, logging, and TypeBox contracts.
2. Implement SQLite migrations, receipts, logical deduplication, relay cursors, queue leases, and retry policy.
3. Implement startup provisioning, static identity handling, NIP-17 receipt, NIP-42 auth, and `kind:10050` publication.
4. Implement GitHub App authentication, mirror fetches, scoped issue reads, issue rendering, and idempotent publication.
5. Implement the persistent mirror, disposable worktrees, report artifacts, trusted preparation, and cleanup.
6. Implement the direct container shell with timeout, output capture, and process cleanup.
7. Integrate pinned Pi RPC, scoped GitHub tools, mandatory provider/model configuration, and structured result submission.
8. Exercise the complete flow against a test relay, temporary repository, fake provider, and fake/fixture GitHub adapter.
9. Validate recovery, redaction, limits, and unattended operation before the first real deployment.

## Deferred parameters and features

Deferred parameters are listed in [MVP decisions](mvp-decisions.md). Deferred features include operator queue-management commands, a dashboard, reporter status replies, attachment fetching, multiple repositories, model fallbacks, and code publication.
