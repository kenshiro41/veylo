import { type SyncEvent } from "@veylo/shared";
import { type AppEnv } from "../context";
import { logFailure, type ObservabilityLogContext } from "../observability/log-failure";
import { notifyRoomBestEffort } from "../room-bridge";
import { roomName, scopeRoom } from "./page-room-protocol";

export function notifySaved(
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
  return notifyRoomBestEffort(env.PAGES, {
    room: roomName(notification),
    path: `/${scopeRoom}`,
    body: notification,
    ignoreStatuses: [403],
    onFailure: () => logFailure("SYNC_NOTIFICATION_FAILED", context),
  });
}
