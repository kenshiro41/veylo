import * as vb from "valibot";
import { type Request as WorkerRequest } from "@cloudflare/workers-types";
import { currentSession, type AppEnv, type Ctx, accounts } from "../context";
declare const Request: typeof WorkerRequest;
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { D1ItemRepository } from "@veylo/db";
import {
  type Attachment,
  attachmentSchema,
  idSchema,
  mutationSchema,
  type SyncEvent,
} from "@veylo/shared";
import { syncCursorSchema, syncStreamSchema, syncWorkspaceSchema } from "@veylo/shared/requests";
import { logFailure, logOperation, type ObservabilityLogContext } from "../observability/log-failure";
import { pushPage, roomName, scopeRoom } from "./page-room";
export const syncRoutes = new Hono<AppEnv>();
syncRoutes.get("/api/sync", async (c) => {
  const workspaceId = vb.parse(syncWorkspaceSchema, c.req.query("workspace"));
  const { userId, id: sessionId } = currentSession(c);
  const cursor = vb.parse(syncCursorSchema, c.req.query("cursor") ?? "0");
  const stream = vb.parse(syncStreamSchema, c.req.query("stream"));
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
  const mutation = vb.parse(mutationSchema, await c.req.json());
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
async function notifySaved(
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
async function upgradeSocket(c: Ctx, pageId: string) {
  if (c.req.header("Origin") !== c.env.APP_ORIGIN)
    throw new HTTPException(403, { message: "ORIGIN_REJECTED" });
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return c.json({ error: "WEBSOCKET_REQUIRED" }, 426);
  const session = currentSession(c);
  const workspaceId = vb.parse(syncWorkspaceSchema, c.req.query("workspace"));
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
syncRoutes.get("/api/pages/:id/socket", (c) => upgradeSocket(c, vb.parse(idSchema, c.req.param("id"))));
syncRoutes.get("/api/sync/socket", (c) => upgradeSocket(c, scopeRoom));
async function storeImmutableAttachment(
  c: Ctx,
  id: string,
  objectKey: string,
  asset: Attachment,
) {
  let currentObjectKey = objectKey;
  const db = accounts(c);
  await db.assertAuthorized(currentSession(c).userId);
  const registered = await db.attachment(id);
  if (registered && registered.vaultId !== asset.vaultId)
    throw new HTTPException(409, { message: "IMMUTABLE_FILE" });
  currentObjectKey = registered?.objectKey ?? `${currentObjectKey}/${crypto.randomUUID()}`;
  const serialized = JSON.stringify(asset);
  const existing = await c.env.FILES.get(currentObjectKey);
  if (existing && (await existing.text()) !== serialized)
    throw new HTTPException(409, { message: "IMMUTABLE_FILE" });
  if (!existing) {
    const stored = await c.env.FILES.put(currentObjectKey, serialized, {
      httpMetadata: { contentType: "application/octet-stream" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (!stored) throw new HTTPException(409);
  }
  return { objectKey: currentObjectKey, created: !existing };
}
async function uploadAttachment(
  c: Ctx,
  asset: Attachment,
  ownerId: string,
  objectKey: string,
) {
  const { id } = asset;
  const userId = currentSession(c).userId;
  const db = accounts(c);
  const upload = await storeImmutableAttachment(c, id, objectKey, asset);
  try {
    const stored = await db.addAttachment(
      {
        id,
        userId: ownerId,
        vaultId: asset.vaultId,
        objectKey: upload.objectKey,
        createdAt: Date.now(),
      },
      asset.keyVersion,
      userId,
    );
    if (stored.meta.changes === 0) {
      await db.assertAuthorized(userId);
      if ((await db.vault(userId, asset.vaultId))?.writable === false)
        throw new HTTPException(403, { message: "WORKSPACE_READ_ONLY" });
      if (!(await db.attachment(id)))
        throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" }); // Another request may have registered the same immutable attachment first.
      await storeImmutableAttachment(c, id, objectKey, asset);
    }
  } finally {
    const registered = await db.attachment(id);
    if (upload.created && registered?.objectKey !== upload.objectKey)
      await c.env.FILES.delete(upload.objectKey);
  }
}
syncRoutes.put("/api/files/:id", async (c) => {
  const asset = vb.parse(attachmentSchema, await c.req.json());
  const id = vb.parse(idSchema, c.req.param("id"));
  const userId = currentSession(c).userId;
  const db = accounts(c);
  const vault = await db.vault(userId, asset.vaultId);
  if (asset.id !== id || !vault || vault.deleted || !["notes", "workspace"].includes(vault.kind))
    throw new HTTPException(404);
  if (!vault.writable) throw new HTTPException(403, { message: "WORKSPACE_READ_ONLY" });
  if (asset.keyVersion !== vault.keyVersion)
    throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
  const ownerId = vault.userId;
  const objectKey = `${ownerId}/${id}${asset.keyVersion === 1 ? "" : `/${asset.keyVersion}`}`;
  await uploadAttachment(c, asset, ownerId, objectKey);
  return c.json({ id });
});
syncRoutes.get("/api/files/:id", async (c) => {
  const id = vb.parse(idSchema, c.req.param("id"));
  const db = accounts(c);
  const userId = currentSession(c).userId;
  const attachment = await db.attachment(id);
  if (!attachment || !(await db.vault(userId, attachment.vaultId))) throw new HTTPException(404);
  const file = await c.env.FILES.get(attachment.objectKey);
  if (!file) throw new HTTPException(404);
  return c.json(vb.parse(attachmentSchema, JSON.parse(await file.text())));
});
