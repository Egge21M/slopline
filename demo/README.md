# Slopline demo

This deliberately tiny Vite app demonstrates Slopline's report intake. Clicking **Do awesome stuff** produces an error, and **Report this issue** opens a shadcn/ui dialog that publishes a `slopline.report.v1` report as a NIP-17 private direct message.

## Configure

Initialize Slopline first and copy the `publicKey` from its `init.completed` log entry. Use the same relay list for the worker and demo:

```bash
cp .env.example .env.local
```

Edit `.env.local`:

```dotenv
VITE_SLOPLINE_PUBLIC_KEY=<64-character-public-key-from-slopline-init>
VITE_SLOPLINE_RELAYS=wss://your-inbox-relay.example
```

Only public connection details are exposed to the browser. The demo generates a fresh ephemeral sender key for each report and does not persist it.

## Run

Start the configured Slopline worker in one terminal. Then run the demo in another:

```bash
cd demo
bun install --frozen-lockfile
bun run dev
```

Open the URL printed by Vite, click **Do awesome stuff**, click **Report this issue**, and submit the prefilled form. A successful publish shows **Report sent to Slopline**. The worker should log `nostr.report_received`, begin triage, and eventually create or suppress the report according to the investigation result.

## Verify

```bash
bun run lint
bun run typecheck
bun run build
```

The relay must accept browser WebSocket connections and NIP-17 `kind:1059` events. If it requires NIP-42 authentication, the demo signs the challenge with its ephemeral sender key.
