# Slopline

Slopline is a self-hosted, AI-assisted bug-triage worker. It receives structured user reports as NIP-17 private messages, lets a Pi coding agent investigate them against one configured private repository, and creates evidence-backed GitHub issues for developer verification.

## How it works

1. A reporting client sends a versioned JSON report to Slopline's static Nostr identity.
2. Slopline verifies and decrypts the NIP-17 message, validates the report, and persists it to a SQLite queue.
3. A worker creates a disposable writable worktree at a recorded repository commit.
4. Pi investigates with a real shell inside the Slopline container and scoped, read-only GitHub issue tools.
5. Pi searches for duplicates, examines source, runs tests or experiments, and submits a structured recommendation.
6. Slopline validates the result and either creates an issue, creates a `needs-verification` issue, or records a confirmed duplicate or spam report without publication.
7. SQLite records every attempt and outcome so crashes and retries do not create duplicate issues.

One Slopline deployment, Nostr identity, and GitHub App installation serve exactly one repository. Reports cannot select or redirect the repository, revision, credentials, or publication destination.

## Agent responsibility

Pi owns semantic triage:

- Understanding the report in natural language
- Inspecting and experimenting with the codebase
- Searching and comparing existing GitHub issues
- Identifying suspected code locations and reproduction paths
- Recommending a disposition and drafting issue content

Slopline's Bun worker owns deterministic mechanics:

- Nostr verification and report validation
- Durable queueing, leases, retries, and deduplication
- Repository preparation and shell lifecycle
- Credentials and scoped tool access
- Result validation, issue publication, and idempotency

## Reliability and security

- The MVP accepts NIP-17 messages only and advertises 1–3 configured inbox relays through a signed `kind:10050` event.
- Reports are deduplicated by Nostr delivery identities and by `(sender public key, report.id)`.
- Pi runs as a pinned, non-interactive process using a mandatory configured provider and model.
- Each investigation gets a disposable writable Git worktree and a real Bash shell inside the Slopline Docker container.
- The shell receives a minimal environment, but it is not sandboxed by Slopline and may access the container filesystem and network.
- Pi reaches its model provider normally and accesses GitHub issues only through repository-scoped read tools.
- GitHub writes use a repository-scoped GitHub App and remain exclusively in the Slopline worker.
- Transient failures retry with backoff; terminal failures and attempt history remain in SQLite.
- Hidden publication markers reconcile crashes after GitHub creates an issue but before Slopline records it.
- Pi-selected regular-file evidence can be retained under the work root (up to 10 MiB per file and 50 MiB per attempt); disposable worktrees are removed after each attempt.

## Issue output

A triaged issue should contain:

- The report description, observed and expected behavior, and reproduction steps
- Application, environment, and attachment-reference context
- The agent's investigation summary and analysis
- Evidence and relevant diagnostic excerpts selected by the agent
- Suspected source locations
- A reproduction hypothesis
- Missing information and confidence
- The investigated commit

Genuine reports that cannot yet be verified are still created with a `needs-verification` label. Only obvious spam and confirmed duplicates are suppressed.

## MVP non-goals

The initial version will not:

- Fix, commit, or push code from the disposable investigation worktree
- Automatically declare reports verified
- Support NIP-04 or multiple repositories per deployment
- Fetch arbitrary attachment references
- Send status replies to reporters
- Provide a user-facing reporting interface
- Provide a report inspection/retry CLI or web dashboard

The MVP operates through automatic retries and structured JSON logs. `slopline init` remains the one provisioning command for identity, database, relay publication, and GitHub validation.

## Project status

The MVP worker is implemented. The accepted design is documented in:

- [MVP decisions](docs/mvp-decisions.md)
- [Implementation architecture](docs/architecture.md)
- [Report contract](docs/report-contract.md)

## Technology baseline

- Linux
- Bun 1.3.14 and strict TypeScript
- Node.js 22.19 or newer for the pinned Pi release (the image currently uses Node.js 22.23.1)
- SQLite through `bun:sqlite`
- Pi through `@earendil-works/pi-coding-agent`
- Nostr through `nostr-tools`
- GitHub App authentication through Octokit
- TypeBox schemas

See the dependency section of [MVP decisions](docs/mvp-decisions.md#dependencies) for the complete application and system dependency list.

## Run from source

Slopline targets Linux and requires Bun 1.3.14, Node.js 22.19 or newer, Git, Bash, and ripgrep. Copy [.env.example](.env.example), fill in the Nostr, GitHub App, and Pi provider settings, and adjust the GitHub private-key path if running directly on the host:

```bash
cp .env.example .env
bun install --frozen-lockfile
bun run check
bun test
```

Generate a Nostr secret once, put its 64-character hexadecimal value in `SLOPLINE_NOSTR_SECRET`, and keep the environment file private. The GitHub App private-key file must also be readable by the Slopline process and inaccessible to group and other users (`chmod 600`). Then initialize and start the worker:

```bash
set -a
source .env
set +a
bun run index.ts init
bun run start
```

Initialization validates the configured Nostr secret, creates the SQLite schema, validates GitHub access, publishes the signed NIP-17 relay list, and logs the public key that reporting clients address. Reuse the same secret across restarts so Slopline keeps the same public identity.

## Run with Docker

The included [Dockerfile](Dockerfile) pins the required Bun and Node.js runtimes, installs Git/Bash/ripgrep, and runs Slopline as the unprivileged `node` user:

```bash
docker build -t slopline .
```

The image stores its database and investigation files under `/var/lib/slopline`. Create a host data directory writable by the image's `node` user (UID 1000 by default), and make the GitHub App private key owned/readable by that user with mode `0600`. Mount the data directory writable and the key read-only:

```bash
docker run --rm --env-file .env \
  -v "$PWD/data:/var/lib/slopline" \
  -v "$PWD/github-app.pem:/etc/slopline/github-app.pem:ro" \
  slopline init

docker run --rm --name slopline --env-file .env \
  -v "$PWD/data:/var/lib/slopline" \
  -v "$PWD/github-app.pem:/etc/slopline/github-app.pem:ro" \
  slopline run
```

The image can use a read-only root filesystem when `/var/lib/slopline` remains writable and `/tmp` is a writable tmpfs. Apply CPU, memory, PID, filesystem, and outbound-network policy through Docker.

## Configuration

The following settings are required:

| Setting | Purpose |
| --- | --- |
| `SLOPLINE_NOSTR_SECRET` | Static 32-byte Nostr secret as 64 hexadecimal characters |
| `SLOPLINE_NOSTR_RELAYS` | Comma-separated list of one to three `ws://` or `wss://` inbox relays |
| `SLOPLINE_GITHUB_APP_ID` | GitHub App ID |
| `SLOPLINE_GITHUB_INSTALLATION_ID` | Installation ID for the target repository |
| `SLOPLINE_GITHUB_PRIVATE_KEY_PATH` | `0600` GitHub App private-key file |
| `SLOPLINE_GITHUB_OWNER` / `SLOPLINE_GITHUB_REPO` | Fixed target repository |
| `SLOPLINE_PI_PROVIDER` / `SLOPLINE_PI_MODEL` | Mandatory Pi provider and model |

`SLOPLINE_DATABASE_PATH` is optional and defaults to `work/slopline.sqlite`. Git mirrors, worktrees, runtime files, and retained evidence are managed in an `investigations` directory beside the database. The container image overrides the database default to `/var/lib/slopline/slopline.sqlite`.

`SLOPLINE_GITHUB_BRANCH` defaults to `main`, and `SLOPLINE_PI_THINKING` defaults to `high`. Provider credentials can use Pi's normal provider environment variable, `SLOPLINE_PI_API_KEY`, or the variables allowlisted by `SLOPLINE_PI_CREDENTIAL_ENV`. `SLOPLINE_PI_EXECUTABLE` can override the default `node_modules/.bin/pi` executable.

Set `SLOPLINE_PI_FAST_MODE=true` with `SLOPLINE_PI_PROVIDER=openai` to request OpenAI Priority processing (`service_tier: "priority"`) for every model call. This reduces latency but uses premium per-token pricing. Fast mode defaults to `false` and is ignored by other providers.

The remaining optional limits, timeouts, retry settings, preparation commands, and their defaults are documented inline in [.env.example](.env.example). `SLOPLINE_PREPARE_COMMANDS` is a JSON array of trusted deployment-owned shell commands run in each fresh worktree before Pi starts.

The GitHub App must be installed only on the configured repository with metadata read, contents read, and issues read/write permissions. The shell environment does not directly inherit worker or model credentials, but this is hygiene rather than isolation: it can inspect any mounted secret or process available inside the container. Treat the entire container as agent-controlled, run it as a non-root user, minimize mounted credentials, and apply Docker network/resource policies at deployment time.

## Demo app

The nested [demo app](demo/README.md) provides a minimal browser-to-Slopline end-to-end path. It shows one deliberately broken action, collects a summary and description in a shadcn/ui dialog, and publishes the resulting `slopline.report.v1` payload as a NIP-17 private message.

Initialize and start Slopline first. Copy the `publicKey` from the `init.completed` log entry, then configure the demo with that key and the same relay list:

```bash
cd demo
cp .env.example .env.local
# Edit VITE_SLOPLINE_PUBLIC_KEY and VITE_SLOPLINE_RELAYS.
bun install --frozen-lockfile
bun run dev
```

Open the Vite URL and follow **Do awesome stuff** → **Report this issue** → **Submit report**. The demo reports a successful relay publish; the worker logs and configured GitHub repository show the subsequent intake, investigation, and publication outcome. The demo uses a fresh ephemeral sender key for each submission and stores no private Nostr key.

## Commands

```text
slopline init
slopline run
slopline schema
```

When running from the checkout, use `bun run index.ts <command>`. The package shortcuts are:

```bash
bun run start   # run the worker
bun run schema  # print the report JSON Schema
bun run check   # type-check
bun test        # run the test suite
```

Runtime output is structured JSON; decrypted reports and credentials are redacted from logs. The report wire format and field limits are described in [Report contract](docs/report-contract.md); `bun run schema` is the executable JSON Schema source for reporting clients.
