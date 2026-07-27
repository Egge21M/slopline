import { BuzzClient } from "buzz-client";
import type { Signer } from "nostr-tools/signer";
import { PlainKeySigner } from "nostr-tools/signer";
import type { SloplineConfig } from "../app/config.ts";
import type { Logger } from "../logging/logger.ts";
import { parseSecret } from "../nostr/identity.ts";
import { asError } from "../shared/errors.ts";

type BuzzConfig = NonNullable<SloplineConfig["buzz"]>;
type BuzzFailurePhase = "connect" | "channel_lookup" | "publish" | "timeout";

interface BuzzChannel {
  messages: { send(content: string): Promise<{ id: string }> };
}

interface BuzzClientSession {
  community: { channels: { get(channelId: string): Promise<BuzzChannel | null> } };
  close(): void;
}

export type BuzzClientConnector = (options: { communityUrl: string; signer: Signer }) => Promise<BuzzClientSession>;

export interface BuzzNotification {
  projectId: string;
  reportId: string;
  issueRepository: string;
  issueNumber: number;
  issueUrl: string;
  title: string;
  channelId?: string;
}

export interface BuzzNotifier {
  notify(notification: BuzzNotification): Promise<void>;
  close(): void;
}

class BuzzNotificationTimeoutError extends Error {
  constructor(timeoutMs: number) { super(`Buzz Notification attempt timed out after ${timeoutMs}ms`); }
}

const connectBuzzClient: BuzzClientConnector = (options) => BuzzClient.connect(options);

export class BuzzNotificationService implements BuzzNotifier {
  private readonly signer: Signer;
  private client?: BuzzClientSession;
  private readonly channels = new Map<string, BuzzChannel>();
  private generation = 0;
  private closed = false;

  constructor(private readonly config: BuzzConfig, private readonly logger: Logger,
    private readonly connect: BuzzClientConnector = connectBuzzClient) {
    this.signer = new PlainKeySigner(parseSecret(config.privateKey));
  }

  async notify(notification: BuzzNotification): Promise<void> {
    const channelId = notification.channelId ?? this.config.channelId;
    const context = {
      projectId: notification.projectId,
      reportId: notification.reportId,
      issueRepository: notification.issueRepository,
      issueNumber: notification.issueNumber,
      issueUrl: notification.issueUrl,
      channelId,
    };
    let phase: BuzzFailurePhase = "connect";
    const generation = this.generation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const attempt = (async () => {
        if (this.closed) throw new Error("Buzz Notification service is closed");
        phase = "connect";
        const client = await this.connectedClient(generation);
        phase = "channel_lookup";
        let channel = this.channels.get(channelId);
        if (!channel) {
          channel = await client.community.channels.get(channelId) ?? undefined;
          if (!channel) throw new Error(`Buzz Notification Channel ${channelId} was not found`);
          this.assertCurrent(generation, client);
          this.channels.set(channelId, channel);
        }
        phase = "publish";
        const message = await channel.messages.send(renderNotification(notification));
        this.assertCurrent(generation, client);
        return message.id;
      })();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BuzzNotificationTimeoutError(this.config.timeoutMs)), this.config.timeoutMs);
      });
      const messageId = await Promise.race([attempt, timeout]);
      this.logger.log("info", "buzz.notification_sent", { ...context, messageId });
    } catch (error) {
      const failurePhase: BuzzFailurePhase = error instanceof BuzzNotificationTimeoutError ? "timeout" : phase;
      const sessionCloseError = this.discardSession();
      this.logger.log("warn", "buzz.notification_failed", {
        ...context, failurePhase, error: asError(error), ...(sessionCloseError ? { sessionCloseError } : {}),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.discardSession();
  }

  private async connectedClient(generation: number): Promise<BuzzClientSession> {
    if (this.client) return this.client;
    const client = await this.connect({ communityUrl: this.config.communityUrl, signer: this.signer });
    this.assertCurrent(generation, client);
    this.client = client;
    return client;
  }

  private assertCurrent(generation: number, client: BuzzClientSession): void {
    if (this.closed || generation !== this.generation) {
      this.closeClient(client);
      throw new Error("Buzz Notification session is no longer active");
    }
  }

  private discardSession(): Error | undefined {
    this.generation += 1;
    const client = this.client;
    this.client = undefined;
    this.channels.clear();
    return client ? this.closeClient(client) : undefined;
  }

  private closeClient(client: BuzzClientSession): Error | undefined {
    try { client.close(); return undefined; } catch (error) { return asError(error); }
  }
}

function renderNotification(notification: BuzzNotification): string {
  return `New Issue · ${notification.projectId} · ${notification.issueRepository}#${notification.issueNumber}\n${notification.title}\n${notification.issueUrl}`;
}
