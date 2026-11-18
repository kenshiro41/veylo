import type { Message, MessageBatch, Request as WorkerRequest } from "@cloudflare/workers-types";
import { idSchema } from "@veylo/shared";
import { z } from "zod";
import type { Env } from "./context";
import { logFailure } from "./log-failure";

declare const Request: typeof WorkerRequest;

export const pageNotificationSchema = z.object({
  pageId: idSchema,
  userId: idSchema,
  workspaceId: idSchema.optional(),
  sessionId: z.string().min(1),
  humanExpiresAt: z.number().finite(),
  cursor: z.number().int().positive(),
});
export type PageNotification = z.infer<typeof pageNotificationSchema>;

type PendingNotification = {
  notification: PageNotification;
  messages: Message[];
};

export async function queue(batch: Pick<MessageBatch, "messages">, env: Env) {
  const pending = new Map<string, PendingNotification>();
  for (const message of batch.messages) {
    const parsed = pageNotificationSchema.safeParse(message.body);
    if (!parsed.success || parsed.data.humanExpiresAt <= Date.now()) {
      message.ack();
      continue;
    }
    const notification = parsed.data;
    const { workspaceId, userId, pageId, sessionId, cursor, humanExpiresAt } = notification;
    const key = JSON.stringify([workspaceId, userId, pageId, sessionId]);
    const group = pending.get(key);
    if (!group) {
      pending.set(key, { notification, messages: [message] });
      continue;
    }
    group.notification.cursor = Math.max(group.notification.cursor, cursor);
    group.notification.humanExpiresAt = Math.max(group.notification.humanExpiresAt, humanExpiresAt);
    group.messages.push(message);
  }
  for (const group of pending.values()) await notifyRoom(env, group);
}

async function notifyRoom(env: Env, { notification, messages }: PendingNotification) {
  const { workspaceId, userId, pageId } = notification;
  try {
    const id = env.PAGES.idFromName(`${workspaceId ?? userId}:${pageId}`);
    const response = await env.PAGES.get(id).fetch(
      new Request(`https://page.internal/${pageId}`, {
        method: "POST",
        body: JSON.stringify(notification),
      }),
    );
    if (response.ok || response.status === 403) {
      for (const message of messages) message.ack();
      return;
    }
  } catch {
    // The queue retries the affected room independently.
  }
  logFailure("SYNC_NOTIFICATION_FAILED");
  for (const message of messages) message.retry();
}
