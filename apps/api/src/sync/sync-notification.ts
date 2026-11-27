import { type Request as WorkerRequest } from "@cloudflare/workers-types";
import { type SyncEvent } from "@veylo/shared";
import { type AppEnv } from "../context";
import { logFailure, type ObservabilityLogContext } from "../observability/log-failure";
import { roomName, scopeRoom } from "./page-room-protocol";

declare const Request: typeof WorkerRequest;

export async function notifySaved(
  env: AppEnv["Bindings"],
  notification: Parameters<typeof roomName>[0] & {
    itemId: string;
    sessionId: string;
    sessionExpiresAt: number;
    cursor: number;
    event: SyncEvent;
    previous?: number;
  },
  context: ObservabilityLogContext,
) {
  try {
    const response = await env.PAGES.get(env.PAGES.idFromName(roomName(notification))).fetch(
      new Request(`https://page.internal/${scopeRoom}`, {
        method: "POST",
        body: JSON.stringify(notification),
      }),
    );
    if (!response.ok && response.status !== 403) logFailure("SYNC_NOTIFICATION_FAILED", context);
  } catch {
    logFailure("SYNC_NOTIFICATION_FAILED", context);
  }
}
