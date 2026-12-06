import { currentSession, type Ctx } from "../context";
import { logFailure } from "../observability/log-failure";
import { notifyRoomBestEffort } from "../room-bridge";
import { roomName, scopeRoom } from "../sync/page-room-protocol";

export function notifyWorkspace(c: Ctx, workspaceId?: string) {
  const { userId, id: sessionId, expiresAt: sessionExpiresAt } = currentSession(c);
  const target = { userId, workspaceId, pageId: scopeRoom };
  const context = {
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
  };
  return notifyRoomBestEffort(c.env.PAGES, {
    room: roomName(target),
    path: `/${scopeRoom}`,
    body: {
      ...target,
      type: "workspace",
      sessionId,
      sessionExpiresAt,
    },
    onFailure: () => logFailure("SYNC_NOTIFICATION_FAILED", context),
  });
}
