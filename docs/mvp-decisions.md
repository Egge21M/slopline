# MVP decisions

Status: legacy MVP record; superseded for multi-Project static triage by parent specification #5 and the ADRs in `docs/adr/`

This record captures the decisions made during the product and technical grilling sessions. It is the source of truth for MVP scope. Later changes should update this file and the architecture together.

## Product

- Slopline is a self-hosted, AI-assisted bug-triage worker.
- It receives structured user bug reports, investigates them against one configured private repository, and creates evidence-backed GitHub issues for developer verification.
- One Slopline deployment, Nostr identity, SQLite database, and GitHub App installation serve exactly one repository.
- Incoming reports cannot select the repository, branch, credentials, commands, or publication destination.

## Report intake

- The MVP accepts NIP-17 private direct messages only. NIP-04 compatibility is out of scope.
- Reporting clients send a versioned JSON value as the content of the NIP-17 message.
- Slopline owns a static Nostr identity supplied through deployment configuration and validated at worker startup.
- The private key is never stored in SQLite, printed during normal operation, or passed to Pi.
- Operators configure 1–3 inbox relays. Slopline publishes and maintains a signed `kind:10050` relay-list event so reporting clients can discover them.
- Slopline supports NIP-42 authentication when an inbox relay requires it.
- Relay subscriptions resume from a persisted timestamp with an overlap window. SQLite deduplication absorbs replayed events.
- Receipt deduplication uses the outer gift-wrap event ID and inner message ID. Logical report deduplication uses `(sender public key, report.id)`.

## Report contract

- TypeBox is the authoring and runtime-validation system for report and investigation schemas.
- Schemas are versioned and exportable as standard JSON Schema.
- The initial report discriminator is `slopline.report.v1`.
- Unknown fields are rejected within a schema version.
- Both the original JSON and normalized report are retained.
- Verbose reports are desirable. Limits exist for transport and abuse resistance, not to force brevity.
- The total decrypted payload limit is configurable and should have a generous default chosen during implementation.
- Large accepted reports are stored in full and written into the investigation worktree rather than copied wholesale into the initial model prompt.
- Attachment references may be included, but the MVP does not fetch them automatically.

See [Report contract](report-contract.md) for the agreed envelope.

## Durable processing

- SQLite, through Bun's built-in `bun:sqlite`, is the durable inbox and queue.
- SQLite runs in WAL mode and uses explicit migrations. No ORM or external queue is required.
- A valid report is persisted before investigation begins.
- Queue states are `received`, `investigating`, `issue_created`, `suppressed`, and `failed`.
- Workers claim reports with expiring leases. A crash returns expired work to the queue.
- Retryable failures use exponential backoff with jitter. Terminal failures retain their attempt history.
- `suppressed` is a successful terminal state for a confirmed duplicate or obvious spam. Uncertainty never causes suppression.
- GitHub publication is effectively once: SQLite uniqueness prevents concurrent local publication, and a stable internal report marker reconciles create-timeout ambiguity.

## Pi investigator

- Pi is the MVP agent harness. Slopline does not integrate directly with any model-provider SDK.
- Pi runs non-interactively as a pinned, separate process with no persistent session.
- Provider and model are mandatory deployment configuration. Slopline has no compiled model default and no automatic cross-provider fallback.
- Every attempt records the Pi version, provider, model, settings, and repository commit.
- Pi owns all semantic work: understanding the report, inspecting source, running experiments, discovering and comparing GitHub issues, recommending a disposition, and drafting issue content.
- Bun does not implement semantic duplicate matching with regexes, embeddings, or heuristics.
- Pi returns a schema-validated `InvestigationResult`; it never controls queue transitions or performs external writes.

## Pi capabilities

- Pi receives a real shell and may freely inspect, build, test, modify, and create files inside its disposable investigation worktree.
- Pi gets scoped, read-only GitHub tools such as `search_issues` and `get_issue`. It may search iteratively and compare issue bodies, labels, comments, symptoms, and code context.
- The GitHub tools force the configured repository, enforce read-only operations and result limits, and keep authentication in the Slopline worker.
- Pi submits its final result through a TypeBox-validated tool.
- Pi has no Nostr tool, GitHub write tool, or deployment tool. Slopline does not intentionally inject worker credentials into Pi tools, but the unsandboxed shell can inspect anything reachable inside the container, including mounted secrets.

## Workspace and execution

- The MVP targets a dedicated Linux Docker container.
- Slopline owns a persistent bare repository mirror and creates a disposable writable Git worktree for each report attempt.
- Each attempt records its exact commit SHA. Worktrees are removed after success, terminal failure retention, or expiration; selected logs and artifacts may be retained separately.
- All filesystem investigation is routed through a direct Bash tool. Pi does not receive the built-in host filesystem tools separately.
- Slopline does not sandbox shell commands. They can access the container filesystem and network; Docker is the isolation, network-policy, and resource-control layer for the first MVP.
- The shell receives a minimal environment, but operators must assume agent-controlled commands can discover any file or process available inside the container.
- Pi's model connection and shell network access follow the container's network policy.
- Pi's scoped GitHub tools remain online through the Slopline worker.
- Slopline may perform trusted repository preparation, including clone/fetch and locked dependency restoration, before the agent shell starts. Preparation commands are deployment/repository configuration, never report-provided commands.

## GitHub

- The MVP requires a GitHub App installed only on the configured repository.
- Required repository permissions are metadata read, contents read, and issues read/write.
- The worker uses short-lived installation tokens for GitHub requests and private Git fetches. Tokens are not persisted in Git configuration or intentionally passed through Pi's tool interface; Docker is not a credential boundary between the worker and its child shell.
- Pi performs semantic duplicate analysis through read-only tools. The worker validates result shape and referenced issue existence but does not second-guess semantic similarity with its own matcher.
- Slopline renders and creates the final issue through deterministic code.
- Genuine but unverified reports are created with `needs-verification` and explicit unknowns.
- Confirmed duplicates and obvious spam are recorded without creating a new issue.

## Startup and operations

- `slopline run` validates the configured Nostr identity, initializes or migrates SQLite, validates the GitHub App installation and repository, and publishes the configured inbox relay list before accepting reports.
- Identity rotation is an explicit deployment configuration change; Slopline never generates or replaces the configured identity.
- The MVP emits structured JSON logs to standard output/error.
- Logs carry event names plus relevant report ID, attempt, state transition, duration, provider/model, commit, and error classification.
- Decrypted payloads, credentials, and unredacted sensitive values are not logged by default.
- A report inspection/retry/debugging CLI and web dashboard are deferred. Automatic retries, logs, and direct SQLite inspection are sufficient for the MVP.

## Dependencies

Application dependencies expected for the MVP:

- `nostr-tools` (the published package; the originally discussed `@nostr/tools` name does not exist)
- `@earendil-works/pi-coding-agent`
- `@octokit/rest`
- `@octokit/auth-app`
- `typebox`

Built-in Bun facilities:

- `bun:sqlite`
- `bun:test`
- Bun subprocess and filesystem facilities

System dependencies:

- Linux
- Bun
- Node.js at the minimum required by the pinned Pi release (currently Node.js 22.19 or newer)
- Git
- Bash
- `ripgrep`
- A Docker-compatible container runtime for deployment

Every application dependency is pinned through the lockfile. Pi itself is pinned because its RPC behavior, tool interfaces, and Node.js requirement can change between releases.

## Explicitly excluded dependencies

The MVP does not require:

- An ORM
- An external queue or database server
- A web framework or dashboard
- A vector database or embedding pipeline
- A model-provider SDK
- A logging framework
- A reporting/debugging CLI framework
- A second nested container, VM, or micro-VM for agent commands

## Non-goals

- Fixing, committing, or pushing code to the configured repository
- Preserving experimental worktree changes after investigation unless selected as evidence
- Automatically declaring reports verified
- Allowing reports to choose repositories, revisions, tools, commands, relays, or GitHub destinations
- Building a user-facing reporting interface
- Sending report receipts or status replies over Nostr
- Fetching arbitrary URLs or attachment references
- Supporting multiple repositories per deployment
- Supporting multiple model fallbacks in one deployment
- Providing operator queue-management commands or a dashboard

## Configurable MVP defaults

Implementation selected these deployment-overridable defaults:

- Decrypted report payload: 8 MiB; individual schema fields also have generous structural ceilings.
- Intake rate: 100 accepted reports per sender and 1,000 globally per hour.
- Queue: five attempts, a 30-minute renewable lease, 30-second initial backoff, and six-hour maximum backoff.
- Pi attempts time out after 30 minutes. Shell commands have a 10-minute wall-clock timeout and 2 MiB captured-output ceiling. CPU, memory, process, filesystem, and network limits belong to Docker deployment policy.
- Worktrees are removed immediately after an attempt. Agent-selected regular-file evidence is retained under the Slopline work root, capped at 10 MiB per file and 50 MiB per attempt.
- Trusted repository preparation commands are a JSON array of deployment-owned Bash commands.

The exact model remains mandatory deployment configuration with no default. Log retention and aggregation outside the process remain deployment concerns.

## Primary references

- [NIP-17 private direct messages](https://github.com/nostr-protocol/nips/blob/master/17.md)
- [`nostr-tools`](https://github.com/nbd-wtf/nostr-tools)
- [Bun SQLite](https://bun.com/docs/runtime/sqlite)
- [Pi SDK and RPC mode](https://pi.dev/docs/latest/sdk)
- [Pi providers](https://pi.dev/docs/latest/providers)
- [Pi security model](https://pi.dev/docs/latest/security)
- [Pi containerization patterns](https://pi.dev/docs/latest/containerization)
- [GitHub App installation authentication](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)
- [TypeBox](https://github.com/sinclairzx81/typebox)
