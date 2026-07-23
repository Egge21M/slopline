import { SimplePool, finalizeEvent, getEventHash, kinds, nip44, type Event, verifyEvent } from "nostr-tools";
import type { ReportInbox } from "../inbox/report-inbox.ts";
import type { Logger } from "../logging/logger.ts";
import type { ReportStore, VerifiedNip17Message } from "../storage/report-store.ts";
import { SloplineError } from "../shared/errors.ts";

export class NostrTransport {
  private static readonly replayOverlapSeconds = 3 * 24 * 60 * 60;
  private readonly pool: SimplePool;
  constructor(private readonly relays: string[], private readonly identity: { secret: Uint8Array; publicKey: string }, private readonly store: ReportStore, private readonly inbox: ReportInbox, private readonly logger: Logger) {
    this.pool = new SimplePool({ enableReconnect: true });
  }

  async publishRelayList(signal?: AbortSignal): Promise<void> {
    const event = finalizeEvent({ kind: 10050, created_at: Math.floor(Date.now() / 1000), content: "", tags: this.relays.map((relay) => ["relay", relay]) }, this.identity.secret);
    await Promise.all(this.pool.publish(this.relays, event, { abort: signal, onauth: (template) => Promise.resolve(finalizeEvent(template, this.identity.secret)) }));
  }

  close(): void { this.pool.destroy(); }

  async run(signal: AbortSignal): Promise<void> {
    if (signal.aborted) { this.close(); return; }
    const subscriptions = this.relays.map((relay) => {
      const since = Math.max(0, (this.store.cursor(relay) ?? 0) - NostrTransport.replayOverlapSeconds);
      return this.pool.subscribe([relay], { kinds: [kinds.GiftWrap], "#p": [this.identity.publicKey], since }, {
        abort: signal,
        onauth: (template) => Promise.resolve(finalizeEvent(template, this.identity.secret)),
        onevent: (event) => { void this.receive(relay, event); },
        onclose: (reasons) => this.logger.log("warn", "nostr.subscription_closed", { relay, reasons }),
      });
    });
    this.logger.log("info", "nostr.listening", { relays: this.relays.length, publicKey: this.identity.publicKey });
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => { subscriptions.forEach((sub) => sub.close()); this.close(); resolve(); }, { once: true }));
  }

  private async receive(relay: string, outer: Event): Promise<void> {
    try {
      const message = this.unwrap(outer);
      const result = this.inbox.accept(message);
      if (result.status === "dropped" || result.status === "rejected") return;
      this.store.updateCursor(relay, Math.min(outer.created_at, Math.floor(Date.now() / 1_000)));
      this.logger.log("info", "nostr.submission_received", {
        relay, status: result.status, projectId: result.projectId,
        reportId: result.status === "accepted" ? result.reportId : undefined,
        reason: result.status === "duplicate" ? result.reason : undefined,
      });
    } catch (error) {
      this.store.updateCursor(relay, Math.min(outer.created_at, Math.floor(Date.now() / 1_000)));
      this.logger.error("nostr.event_rejected", error, { relay, outerId: outer.id });
    }
  }

  private unwrap(outer: Event): VerifiedNip17Message {
    return unwrapNip17(outer, this.identity);
  }
}

export function unwrapNip17(outer: Event, identity: { secret: Uint8Array; publicKey: string }): VerifiedNip17Message {
  if (outer.kind !== kinds.GiftWrap || !verifyEvent(outer)) throw new SloplineError("Invalid gift-wrap event", "validation");
  if (outer.created_at < 0 || outer.created_at > Math.floor(Date.now() / 1_000) + 300) throw new SloplineError("Gift wrap timestamp is outside the accepted range", "validation");
  if (!outer.tags.some((tag) => tag[0] === "p" && tag[1] === identity.publicKey)) throw new SloplineError("Gift wrap is not addressed to this identity", "validation");
  if (outer.content.length > 16 * 1024 * 1024) throw new SloplineError("Encrypted gift wrap is too large", "validation");
  const seal = JSON.parse(nip44.decrypt(outer.content, nip44.getConversationKey(identity.secret, outer.pubkey))) as Event;
  if (seal.kind !== kinds.Seal || !verifyEvent(seal)) throw new SloplineError("Invalid NIP-59 seal", "validation");
  const rumor = JSON.parse(nip44.decrypt(seal.content, nip44.getConversationKey(identity.secret, seal.pubkey))) as Event;
  if (rumor.kind !== kinds.PrivateDirectMessage || rumor.pubkey !== seal.pubkey || getEventHash(rumor) !== rumor.id) throw new SloplineError("Seal and rumor authors do not match", "validation");
  if (!rumor.tags.some((tag) => tag[0] === "p" && tag[1] === identity.publicKey)) throw new SloplineError("Rumor is not addressed to this identity", "validation");
  return { outerId: outer.id, innerId: rumor.id, sender: rumor.pubkey, createdAt: rumor.created_at, content: rumor.content };
}
