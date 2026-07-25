import {
  finalizeEvent,
  generateSecretKey,
  nip17,
  SimplePool,
} from "nostr-tools"
import { createSubmission, type BugReportV1 } from "./submission"

export type { BugReportV1 } from "./submission"

const PUBLIC_KEY_PATTERN = /^[0-9a-f]{64}$/i

function loadConfiguration() {
  const publicKey = import.meta.env.VITE_SLOPLINE_PUBLIC_KEY?.trim()
  const intakeSecret = import.meta.env.VITE_SLOPLINE_INTAKE_SECRET?.trim()
  const relays = (import.meta.env.VITE_SLOPLINE_RELAYS ?? "")
    .split(",")
    .map((relay) => relay.trim())
    .filter(Boolean)

  if (!publicKey || !PUBLIC_KEY_PATTERN.test(publicKey)) {
    throw new Error(
      "Set VITE_SLOPLINE_PUBLIC_KEY to the 64-character public key printed when slopline starts."
    )
  }

  if (!intakeSecret || !/^[0-9a-f]{64}$/.test(intakeSecret)) {
    throw new Error(
      "Set VITE_SLOPLINE_INTAKE_SECRET to the Project's 64-character lowercase hexadecimal Intake Secret."
    )
  }

  if (
    relays.length < 1 ||
    relays.length > 3 ||
    relays.some((relay) => !/^wss?:\/\//.test(relay))
  ) {
    throw new Error(
      "Set VITE_SLOPLINE_RELAYS to one to three comma-separated ws:// or wss:// relay URLs."
    )
  }

  return { publicKey: publicKey.toLowerCase(), intakeSecret, relays }
}

export async function sendReport(report: BugReportV1): Promise<void> {
  const { publicKey, intakeSecret, relays } = loadConfiguration()
  const senderSecret = generateSecretKey()
  const event = nip17.wrapEvent(
    senderSecret,
    { publicKey, relayUrl: relays[0] },
    JSON.stringify(createSubmission(report, intakeSecret))
  )
  const pool = new SimplePool({ enableReconnect: false })
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), 10_000)

  try {
    await Promise.any(
      pool.publish(relays, event, {
        abort: controller.signal,
        onauth: (template) =>
          Promise.resolve(finalizeEvent(template, senderSecret)),
      })
    )
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        "The relay did not accept the report within 10 seconds.",
        {
          cause: error,
        }
      )
    }

    const reason =
      error instanceof Error && error.message ? ` ${error.message}` : ""
    throw new Error(`No configured relay accepted the report.${reason}`, {
      cause: error,
    })
  } finally {
    window.clearTimeout(timer)
    pool.destroy()
  }
}
