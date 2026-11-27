import { type Request as WorkerRequest } from "@cloudflare/workers-types";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { syncWorkspaceSchema } from "@veylo/shared/requests";
import { currentSession, type Ctx, accounts } from "../context";
import { logOperation } from "../observability/log-failure";
import { roomName } from "./page-room-protocol";

declare const Request: typeof WorkerRequest;

export async function upgradeSocket(c: Ctx, pageId: string) {
  if (c.req.header("Origin") !== c.env.APP_ORIGIN)
    throw new HTTPException(403, { message: "ORIGIN_REJECTED" });
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return c.json({ error: "WEBSOCKET_REQUIRED" }, 426);
  const session = currentSession(c);
  const workspaceId = v.parse(syncWorkspaceSchema, c.req.query("workspace"));
  if (workspaceId) {
    const vault = await accounts(c).vault(session.userId, workspaceId);
    if (!vault || vault.deleted || vault.kind !== "workspace") throw new HTTPException(404);
  }
  const response = await c.env.PAGES.get(
    c.env.PAGES.idFromName(roomName({ userId: session.userId, workspaceId, pageId })),
  ).fetch(
    new Request(`https://page.internal/${pageId}`, {
      headers: {
        Upgrade: "websocket",
        "X-Veylo-Session": session.id,
        "X-Veylo-User": session.userId,
        "X-Veylo-Session-Expires": String(session.expiresAt),
        ...(workspaceId ? { "X-Veylo-Workspace": workspaceId } : {}),
        "X-Veylo-Notify": c.req.query("notify") ?? "",
      },
    }),
  ); // Binding responses have immutable headers; Hono's security middleware adds headers.
  logOperation("ws_connect", null, {
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
    status: response.status,
    durationMs: Date.now() - c.get("startedAt"),
    reconnect: c.req.query("reconnect") === "1",
  });
  const init = {
    status: response.status,
    headers: response.headers,
    webSocket: response.webSocket,
  };
  return new Response(response.body, init);
}
