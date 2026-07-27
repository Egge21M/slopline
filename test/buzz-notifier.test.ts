import { expect, test } from "bun:test";
import { BuzzNotificationService, type BuzzClientConnector } from "../src/buzz/notifier.ts";
import { Logger, type LogFields, type LogLevel } from "../src/logging/logger.ts";

class CapturingLogger extends Logger {
  records: Array<{ level: LogLevel; event: string; fields: LogFields }> = [];
  override log(level: LogLevel, event: string, fields: LogFields = {}): void { this.records.push({ level, event, fields }); }
}

const buzzConfig = {
  communityUrl: "wss://buzz.example",
  privateKey: "ab".repeat(32),
  channelId: "engineering",
  timeoutMs: 1_000,
};
const notification = {
  projectId: "example-app", reportId: "report-1", issueRepository: "example/private-issues",
  issueNumber: 42, issueUrl: "https://github.com/example/private-issues/issues/42", title: "Save can terminate the app",
};

test("publishes the agreed plain-text Buzz Notification with inherited and overridden Channels", async () => {
  const sent: Array<{ channelId: string; content: string }> = [];
  const lookups: string[] = [];
  let connections = 0;
  const connector: BuzzClientConnector = async ({ communityUrl, signer }) => {
    connections += 1;
    expect(communityUrl).toBe("wss://buzz.example");
    expect(await signer.getPublicKey()).toHaveLength(64);
    return {
      community: { channels: { get: async (channelId) => {
        lookups.push(channelId);
        return { messages: { send: async (content) => {
          sent.push({ channelId, content });
          return { id: `message-${sent.length}` };
        } } };
      } } },
      close() {},
    };
  };
  const logger = new CapturingLogger("debug");
  const notifier = new BuzzNotificationService(buzzConfig, logger, connector);
  expect(connections).toBe(0);
  await notifier.notify({ ...notification, channelId: "app-team" });
  await notifier.notify({ ...notification, reportId: "report-2", issueNumber: 43 });
  await notifier.notify({ ...notification, reportId: "report-3", issueNumber: 44, channelId: "app-team" });

  expect(connections).toBe(1);
  expect(lookups).toEqual(["app-team", "engineering"]);
  expect(sent[0]).toEqual({
    channelId: "app-team",
    content: "New Issue · example-app · example/private-issues#42\nSave can terminate the app\nhttps://github.com/example/private-issues/issues/42",
  });
  expect(logger.records.filter(({ event }) => event === "buzz.notification_sent")).toEqual([
    expect.objectContaining({ level: "info", fields: expect.objectContaining({
      projectId: "example-app", reportId: "report-1", issueRepository: "example/private-issues", issueNumber: 42,
      issueUrl: "https://github.com/example/private-issues/issues/42", channelId: "app-team", messageId: "message-1",
    }) }),
    expect.objectContaining({ level: "info", fields: expect.objectContaining({ channelId: "engineering", messageId: "message-2" }) }),
    expect.objectContaining({ level: "info", fields: expect.objectContaining({ channelId: "app-team", messageId: "message-3" }) }),
  ]);
});

test("warns with the failed Buzz phase and reconnects only for a later Issue", async () => {
  for (const expectedPhase of ["connect", "channel_lookup", "publish"] as const) {
    let connections = 0;
    let closes = 0;
    const logger = new CapturingLogger("debug");
    const connector: BuzzClientConnector = async () => {
      connections += 1;
      if (connections === 1 && expectedPhase === "connect") throw new Error("private relay failure");
      return {
        community: { channels: { get: async () => {
          if (connections === 1 && expectedPhase === "channel_lookup") throw new Error("private lookup failure");
          return { messages: { send: async () => {
            if (connections === 1 && expectedPhase === "publish") throw new Error("private publish failure");
            return { id: "later-message" };
          } } };
        } } },
        close() {
          closes += 1;
          if (expectedPhase === "publish") throw new Error("private close failure");
        },
      };
    };
    const notifier = new BuzzNotificationService(buzzConfig, logger, connector);

    await notifier.notify(notification);
    expect(connections).toBe(1);
    const failure = logger.records.find(({ event }) => event === "buzz.notification_failed");
    expect(failure).toMatchObject({
      level: "warn", fields: { failurePhase: expectedPhase, channelId: "engineering" },
    });
    if (expectedPhase === "publish") expect(failure?.fields.sessionCloseError).toMatchObject({ message: "private close failure" });

    await notifier.notify({ ...notification, reportId: "report-2" });
    expect(connections).toBe(2);
    expect(logger.records.find(({ event }) => event === "buzz.notification_sent")?.fields.messageId).toBe("later-message");
    notifier.close();
    notifier.close();
    expect(closes).toBe(expectedPhase === "connect" ? 1 : 2);
  }
});

test("bounds the entire Buzz attempt, discards the session, and continues", async () => {
  let connections = 0;
  let closes = 0;
  const logger = new CapturingLogger("debug");
  const connector: BuzzClientConnector = async () => {
    connections += 1;
    return {
      community: { channels: { get: async () => ({ messages: { send: async () => {
        if (connections === 1) return await new Promise<{ id: string }>(() => {});
        return { id: "reconnected-message" };
      } } }) } },
      close() { closes += 1; },
    };
  };
  const notifier = new BuzzNotificationService({ ...buzzConfig, timeoutMs: 5 }, logger, connector);

  await notifier.notify(notification);

  expect(connections).toBe(1);
  expect(closes).toBe(1);
  expect(logger.records.find(({ event }) => event === "buzz.notification_failed")).toMatchObject({
    level: "warn", fields: { failurePhase: "timeout", channelId: "engineering" },
  });
  await notifier.notify({ ...notification, reportId: "report-2" });
  expect(connections).toBe(2);
  expect(logger.records.find(({ event }) => event === "buzz.notification_sent")?.fields.messageId).toBe("reconnected-message");
});
