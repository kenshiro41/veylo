import { Hono } from "hono";
import * as v from "valibot";
import { D1ItemRepository } from "@veylo/db";
import { idSchema, mutationSchema } from "@veylo/shared";
import { syncCursorSchema, syncStreamSchema, syncWorkspaceSchema } from "@veylo/shared/requests";
import { currentSession, type AppEnv, accounts } from "../context";
import { logOperation } from "../observability/log-failure";
import { getAttachment, putAttachment } from "./attachment-routes";
import { pushPage } from "./page-room-mutation";
import { scopeRoom } from "./page-room-protocol";
import { notifySaved } from "./sync-notification";
import { upgradeSocket } from "./sync-socket";

export const syncRoutes = new Hono<AppEnv>();
syncRoutes.get("/api/sync", async (c) => {
  const workspaceId = v.parse(syncWorkspaceSchema, c.req.query("workspace"));
  const { userId, id: sessionId } = currentSession(c);
  const cursor = v.parse(syncCursorSchema, c.req.query("cursor") ?? "0");
  const stream = v.parse(syncStreamSchema, c.req.query("stream"));
  const items = new D1ItemRepository(c.env.DB, sessionId);
  const logPull = () =>
    logOperation("sync_pull", null, {
      appOrigin: c.env.APP_ORIGIN,
      correlationId: c.get("correlationId"),
      status: 200,
      durationMs: Date.now() - c.get("startedAt"),
      d1Writes: 0,
    });
  if (stream) {
    const page = await items.pullStream(
      userId,
      cursor,
      workspaceId,
      stream === "navigation" ? undefined : stream,
    );
    logPull();
    return c.json(page);
  }
  const page = await items.pull(userId, cursor, ...(workspaceId ? [workspaceId] : []));
  logPull();
  return c.json(page);
});
syncRoutes.post("/api/sync", async (c) => {
  const mutation = v.parse(mutationSchema, await c.req.json());
  const { userId, id: sessionId, expiresAt: sessionExpiresAt } = currentSession(c);
  const { result, vault } = await pushPage(
    c.env,
    mutation,
    { userId, sessionId },
    await accounts(c).vault(userId, mutation.item.vaultId),
  );
  const logContext = {
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
    durationMs: Date.now() - c.get("startedAt"),
  };
  if (!result.ok) {
    logOperation("sync_push", "SYNC_CONFLICT", { ...logContext, status: 409, d1Writes: 0 });
    return c.json({ item: result.item, version: result.version }, 409);
  }
  logOperation("sync_push", null, { ...logContext, status: 200, d1Writes: 1 });
  const notification = {
    userId,
    sessionId,
    pageId: scopeRoom,
    itemId: mutation.item.id,
    workspaceId: vault.kind === "workspace" ? vault.id : undefined,
    sessionExpiresAt,
    cursor: result.event.cursor,
    event: result.event,
    previous: result.navigationPrevious ?? undefined,
  };
  c.executionCtx.waitUntil(notifySaved(c.env, notification, logContext));
  return c.json(result.event);
});

syncRoutes.get("/api/pages/:id/socket", (c) =>
  upgradeSocket(c, v.parse(idSchema, c.req.param("id"))),
);
syncRoutes.get("/api/sync/socket", (c) => upgradeSocket(c, scopeRoom));

syncRoutes.put("/api/files/:id", putAttachment);
syncRoutes.get("/api/files/:id", getAttachment);
