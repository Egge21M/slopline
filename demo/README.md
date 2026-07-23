# Slopline demo

This deliberately tiny Vite app demonstrates Slopline's Project intake. Clicking **Do awesome stuff** produces an error, and **Report this issue** opens a shadcn/ui dialog that wraps a `slopline.report.v1` Bug Report in a `slopline.submission.v1` Submission and publishes it as a NIP-17 private direct message.

## Configure

Start Slopline, copy the `publicKey` from its `worker.started` log entry, and choose one configured Intake Secret for the demo's Project. Use the same relay list for the worker and demo:

```bash
cp .env.example .env.local
```

Edit `.env.local`:

```dotenv
VITE_SLOPLINE_PUBLIC_KEY=<64-character-public-key-from-slopline-run>
VITE_SLOPLINE_INTAKE_SECRET=<64-lowercase-hex-project-intake-secret>
VITE_SLOPLINE_RELAYS=wss://your-inbox-relay.example
```

The Intake Secret is embedded in the browser bundle and provides coarse admission rather than durable secrecy. The demo generates a fresh ephemeral sender key for each Submission and does not persist it.

## Run

Start the configured Slopline worker in one terminal. Then run the demo in another:

```bash
cd demo
bun install --frozen-lockfile
bun run dev
```

Open the URL printed by Vite, click **Do awesome stuff**, click **Report this issue**, and submit the prefilled form. A successful publish shows **Report sent to Slopline**. The worker should log `nostr.submission_received`, begin triage, and eventually create or suppress the report according to the investigation result.

## Verify

```bash
bun run lint
bun run typecheck
bun run build
```

The relay must accept browser WebSocket connections and NIP-17 `kind:1059` events. If it requires NIP-42 authentication, the demo signs the challenge with its ephemeral sender key.
