import type { Request as WorkerRequest } from "@cloudflare/workers-types";
import { currentSession, type Ctx } from "../context";
import { logFailure } from "../observability/log-failure";
import { roomName, scopeRoom } from "../sync/page-room-protocol";

declare const Request: typeof WorkerRequest;

export async function notifyWorkspace(c: Ctx, workspaceId?: string) {
  const { userId, id: sessionId, expiresAt: sessionExpiresAt } = currentSession(c);
  const target = { userId, workspaceId, pageId: scopeRoom };
  const context = {
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
  };
  try {
    const rooms = c.env.PAGES;
    const response = await rooms.get(rooms.idFromName(roomName(target))).fetch(
      new Request(`https://page.internal/${scopeRoom}`, {
        method: "POST",
        body: JSON.stringify({
          ...target,
          type: "workspace",
          sessionId,
          sessionExpiresAt,
        }),
      }),
    );
    if (!response.ok) logFailure("SYNC_NOTIFICATION_FAILED", context);
  } catch {
    logFailure("SYNC_NOTIFICATION_FAILED", context);
  }
}
