import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { D1ItemRepository, replacePersonalRevision } from "@veylo/db";
import { PQ_REVIEW, eventSchema, idSchema, mutationSchema, requireValue } from "@veylo/shared";
import { syncCursorSchema, syncStreamSchema, syncWorkspaceSchema } from "@veylo/shared/requests";
import { currentSession, type AppEnv, type Ctx, accounts } from "../context";
import { checkEdgeLimit } from "../http/request-middleware";
import { logOperation } from "../observability/log-failure";
import { listMigrationFiles, migrateAttachment } from "./attachment-migration";
import { getAttachment, putAttachment } from "./attachment-routes";
import { pushPage } from "./page-room-mutation";
import { scopeRoom } from "./page-room-protocol";
import { notifySaved } from "./sync-notification";
import { upgradeSocket } from "./sync-socket";
import { collectTrashAttachments } from "./trash-gc";

export const syncRoutes = new Hono<AppEnv>();
function limitTransfer(c: Ctx) {
  const resource = c.req.path === "/api/sync" ? "sync" : "file";
  return checkEdgeLimit(
    requireValue(c.env.RATE_LIMITER),
    `${resource}:${c.req.method}:${currentSession(c).userId}`,
  );
}
syncRoutes.get("/api/sync", async (c) => {
  await limitTransfer(c);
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
if (PQ_REVIEW) {
  syncRoutes.post("/api/files", async (c) => {
    await limitTransfer(c);
    return listMigrationFiles(c);
  });
  syncRoutes.post("/api/files/:id", async (c) => {
    await limitTransfer(c);
    return migrateAttachment(c);
  });
  syncRoutes.put("/api/sync", async (c) => {
    await limitTransfer(c);
    const { event, previous } = v.parse(
      v.strictObject({
        event: eventSchema,
        previous: v.strictObject({
          keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
          iv: v.pipe(v.string(), v.length(16)),
        }),
      }),
      await c.req.json(),
    );
    if (!(await replacePersonalRevision(c.env.DB, currentSession(c), event, previous))) {
      throw new HTTPException(409, { message: "KEY_CONFLICT" });
    }
    return c.json(event.cursor);
  });
}

syncRoutes.post("/api/sync", async (c) => {
  await limitTransfer(c);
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

syncRoutes.put("/api/files/:id", async (c) => {
  await limitTransfer(c);
  return putAttachment(c);
});
syncRoutes.get("/api/files/:id", async (c) => {
  await limitTransfer(c);
  return getAttachment(c);
});
syncRoutes.post("/api/trash/gc", async (c) => {
  await limitTransfer(c);
  return c.json(await collectTrashAttachments(c, await c.req.json()));
});
