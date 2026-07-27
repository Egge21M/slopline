# Slopline

Slopline is a self-hosted, AI-assisted bug-triage worker. One process can boot a catalog of Projects behind a shared Nostr Inbox Identity, with a Source Repository and resolved Issue Repository for each Project.

## How it works

1. A Reporting Client sends a versioned Submission with an Intake Secret and nested Bug Report to the shared Nostr Inbox Identity.
2. Slopline verifies and decrypts the NIP-17 message, resolves its Project from the Intake Secret, strips the secret, assigns a Report ID, and persists the Accepted Report to one SQLite FIFO.
3. A worker creates a disposable detached worktree at a recorded Source Repository commit.
4. Pi reads the sanitized Accepted Report and inspects regular tracked source through bounded, read-only tools alongside scoped issue-reading tools.
5. Pi performs best-effort static analysis, searches for Semantic Duplicates, and submits a structured recommendation.
6. Slopline validates the result and either creates an issue, creates a `needs-verification` issue, or records a confirmed duplicate or spam report without publication.
7. SQLite records every attempt and outcome so crashes and retries do not create duplicate issues.
8. If configured, Slopline makes one bounded, best-effort Buzz Notification attempt after recording a created or reconciled Issue.

One Slopline deployment uses one Inbox Identity, one global queue, and one GitHub App identity. Repository access remains installation-local, and every configured repository is validated before relay intake starts.

## Agent responsibility

Pi owns semantic triage:

- Understanding the report in natural language
- Inspecting the selected source commit without executing or modifying it
- Searching and comparing existing GitHub issues
- Identifying relevant source code and information still needed for verification
- Recommending a disposition and drafting issue content

Slopline's Bun worker owns deterministic mechanics:

- Nostr verification and report validation
- Durable queueing, leases, retries, and deduplication
- Source Repository mirror, worktree, and cleanup lifecycle
- Credentials and scoped tool access
- Result validation, issue publication, and idempotency

## Reliability and security

- The MVP accepts NIP-17 messages only and advertises 1–3 configured inbox relays through a signed `kind:10050` event.
- Transport Duplicates are recognized by outer and inner Nostr event IDs; distinct messages remain distinct Reports even when their content matches.
- Pi runs as a pinned, non-interactive process using a mandatory configured provider and model.
- Each Investigation gets a disposable detached Git worktree, but Accepted Report content is never written into it.
- Pi receives only `read_report`, `list_source`, `search_source`, `read_source`, scoped issue reads, and final submission. Built-in filesystem, shell, network, and write tools are disabled.
- Source tools expose bounded content from regular Git-tracked files at the recorded commit and deny Git metadata, untracked files, symlinks, submodules, path escapes, binary files, and excessive content.
- Pi reaches its configured model provider normally; provider credentials are not projected through Investigation tools.
- GitHub writes use a repository-scoped GitHub App and remain exclusively in the Slopline worker.
- Transient failures retry with backoff; terminal failures and attempt history remain in SQLite.
- Hidden publication markers reconcile crashes after GitHub creates an issue but before Slopline records it.
- Optional Buzz Notifications announce new Issues without copying report or Investigation body content; delivery failures never change report state.
- Disposable worktrees are removed after every attempt. Slopline does not retain Investigation filesystem artifacts.

## Issue output

A triaged issue should contain:

- The report description, observed and expected behavior, and reproduction steps
- Application, environment, and attachment-reference context
- The agent's investigation summary and analysis
- Concise Source Findings linked to regular tracked files at the exact investigated commit, with line ranges when known
- A visible notice that Slopline performed static inspection and did not build, execute, test, or reproduce the application
- Missing information and confidence
- The investigated commit

`create` requires coherent strong static evidence. Runtime-dependent or weakly localized conclusions are still published with a `needs-verification` label, and may have no Source Findings when static inspection cannot localize the problem. Only obvious spam and confirmed Semantic Duplicates are suppressed.

## MVP non-goals

The initial version will not:

- Build, execute, test, reproduce, modify, commit, or push Project source
- Automatically declare reports verified
- Support NIP-04 or multiple worker processes sharing one queue
- Fetch arbitrary attachment references
- Send status replies to reporters
- Provide a user-facing reporting interface
- Provide a report inspection/retry CLI or web dashboard

The MVP operates through automatic retries and structured JSON logs. Worker startup validates configuration and GitHub access, initializes the database, and publishes the configured relay list before accepting reports. Buzz is connected lazily only when an Issue needs a notification.

## Project status

The MVP worker is implemented. The accepted design is documented in:

- [MVP decisions](docs/mvp-decisions.md)
- [Implementation architecture](docs/architecture.md)
- [Report contract](docs/report-contract.md)

The approved multi-Project implementation is developed on `feat/multi-project-static-triage` under [parent specification #5](https://github.com/Egge21M/slopline/issues/5).

## Technology baseline

- Linux
- Bun 1.3.14 and strict TypeScript
- Node.js 22.19 or newer for the pinned Pi release (the image currently uses Node.js 22.23.1)
- SQLite through `bun:sqlite`
- Pi through `@earendil-works/pi-coding-agent`
- Nostr through `nostr-tools`
- Buzz through `buzz-client`
- GitHub App authentication through Octokit
- TypeBox schemas

See the dependency section of [MVP decisions](docs/mvp-decisions.md#dependencies) for the complete application and system dependency list.

## Run from source

Slopline targets Linux and requires Bun 1.3.14, Node.js 22.19 or newer, and Git. Install and verify the checkout, then copy the placeholder configuration somewhere private:

```bash
bun install --frozen-lockfile
bun run check
bun test
cp slopline.example.yaml /secure/location/slopline.yaml
chmod 600 /secure/location/slopline.yaml
```

Replace every placeholder. The populated YAML contains the Inbox private key, optional independent Buzz Notification private key, GitHub App private key, Pi credentials, and all Intake Secrets, so treat the entire file as a secret. `SLOPLINE_CONFIG_PATH` is the only runtime configuration entry point:

```bash
SLOPLINE_CONFIG_PATH=/secure/location/slopline.yaml bun run start
```

Startup strictly validates the whole YAML, opens SQLite, validates every Project's Source and resolved Issue Repository, required GitHub App permissions, and Source branch, and only then publishes the relay list. An omitted Source branch resolves from GitHub's default branch once per startup. Repository mirrors and the optional Buzz connection remain lazy. Buzz connectivity, NIP-42 authentication, Channel lookup, and authorization are runtime concerns and cannot prevent startup. If any Project fails, the process closes opened resources and exits without accepting reports. Reuse the same Inbox private key across restarts so Slopline keeps the same public identity.

During Investigation, Slopline clones and refreshes only the Project's Source Repository. Issue search, issue detail retrieval, Semantic Duplicate validation, publication-marker reconciliation, label management, and issue creation are all bound to the resolved Issue Repository and its installation ID. Source Finding links still point to the exact commit in the Source Repository. For a Unified Project, the omitted `issues` entry resolves to `source` and follows this same processing path.

## Run with Docker

The included [Dockerfile](Dockerfile) pins the required Bun and Node.js runtimes, installs Git, and runs Slopline as the unprivileged `node` user:

```bash
docker build -t slopline .
```

The example YAML stores database and investigation files under `/var/lib/slopline`. Create a host data directory writable by the image's `node` user (UID 1000 by default). Mount the populated YAML read-only and pass only its in-container path:

```bash
docker run --rm --name slopline \
  -e SLOPLINE_CONFIG_PATH=/run/secrets/slopline.yaml \
  -v "$PWD/data:/var/lib/slopline" \
  -v "/secure/location/slopline.yaml:/run/secrets/slopline.yaml:ro" \
  slopline run
```

Deployment platforms should provide the complete YAML as one mounted secret file rather than splitting its values into environment variables. For example, a base64-encoded Fly.io secret can be mounted as a file. The image can use a read-only root filesystem when `/var/lib/slopline` remains writable and `/tmp` is a writable tmpfs. Apply CPU, memory, PID, filesystem, and outbound-network policy through Docker.

## Configuration

The complete schema is illustrated in [slopline.example.yaml](slopline.example.yaml). Every object is strict: unknown fields, missing required values, wrong types, invalid global limits, malformed Project IDs or Intake Secrets, and ambiguous catalog ownership fail loading. Relative storage paths resolve from the YAML file's directory.

Every Project requires a lowercase `id`, one or more 64-character lowercase hexadecimal Intake Secrets, and one Source Repository. A separate Issue Repository is optional; omission creates a Unified Project. Source and resolved Issue Repository owner/name identities are exclusive to one Project and persist in SQLite. Changing either identity later fails startup, while changing a branch or installation ID is allowed.

The single GitHub App must have metadata access everywhere, contents read on every Source Repository, and issues write on every resolved Issue Repository. Each repository carries its own installation ID. Pi settings and embedded provider credentials, queue behavior, rate limits, storage, logging, Inbox key, and relay list are process-wide.

The optional strict `buzz` block enables Buzz Notifications and requires a Buzz Community URL, explicit 64-character lowercase hexadecimal private key, default Notification Channel ID, and whole-attempt timeout. Its Notification Identity is independent from the Inbox Identity, although an operator may explicitly place the same key in both fields. A Project may set `buzzChannelId` to override only the default Channel; such an override is invalid without the process-wide `buzz` block. Slopline connects lazily, caches a successful client and Channels, and makes one awaited attempt after each fresh or marker-reconciled Issue publication. There is no queue, persistence, replay, or retry. A failure or timeout emits `buzz.notification_failed`, discards the session, and leaves the report successful; a send emits `buzz.notification_sent` with the returned Message ID.

Publication audit records retain the Project ID, resolved Issue Repository owner/name, successful attempt number, issue number and URL, hidden Report-ID marker, and publication time. Buzz delivery has no persistent record beyond structured success or failure logs. Structured logs correlate repository operations by Project, Report, attempt, and `repositoryRole` without emitting installation tokens, private keys, Intake Secrets, report payloads, or Buzz Notification content.

## Demo app

The nested [demo app](demo/README.md) provides a minimal browser-to-Slopline end-to-end path. It shows one deliberately broken action, collects a summary and description in a shadcn/ui dialog, and publishes a `slopline.submission.v1` envelope containing the configured Intake Secret and nested `slopline.report.v1` Bug Report.

Start Slopline first. Copy the `publicKey` from the `worker.started` log entry, then configure the demo with that key and the same relay list:

```bash
cd demo
cp .env.example .env.local
# Edit VITE_SLOPLINE_PUBLIC_KEY, VITE_SLOPLINE_INTAKE_SECRET, and VITE_SLOPLINE_RELAYS.
bun install --frozen-lockfile
bun run dev
```

Open the Vite URL and follow **Do awesome stuff** → **Report this issue** → **Submit report**. The demo reports a successful relay publish; the worker logs and configured GitHub repository show the subsequent intake, investigation, and publication outcome. The demo uses a fresh ephemeral sender key for each submission and stores no private Nostr key.

## Commands

```text
slopline run
slopline schema
```

When running from the checkout, use `bun run index.ts <command>`. The package shortcuts are:

```bash
bun run start   # run the worker
bun run schema  # print the Submission JSON Schema
bun run check   # type-check
bun test        # run the test suite
```

Runtime output is structured JSON; decrypted reports and credentials are redacted from logs. The Submission wire format and field limits are described in [Submission contract](docs/report-contract.md); `bun run schema` is the executable JSON Schema source for Reporting Clients.
