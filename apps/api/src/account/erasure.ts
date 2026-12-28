import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { tokenHash } from "@veylo/auth";
import { drainErasure, commitErasure, erasureStatus, prepareErasure } from "@veylo/db";
import { type Env, cookie, type Ctx, currentSession, recent } from "../context";
import { deviceRoomName } from "../devices/device-room";
import { postRoomNotification } from "../room-bridge";
import { scopeRoom, roomName } from "../sync/page-room-protocol";

const requestId = v.pipe(v.string(), v.uuid());
const secret = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const expectedUserId = v.pipe(v.string(), v.minLength(1));
const targetIds = v.array(v.pipe(v.string(), v.uuid()));

export function erasureEnabled(c: Ctx) {
  return enabled(c.env);
}
function enabled(env: Env) {
  if (env.ACCOUNT_ERASURE !== "review") return false;
  const origin = new URL(env.APP_ORIGIN);
  return (
    origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
  );
}

export function requireEnabled(c: Ctx) {
  if (!erasureEnabled(c)) throw new HTTPException(404);
}

export async function prepare(c: Ctx, input: unknown) {
  requireEnabled(c);

  const body = v.parse(v.object({ expectedUserId }), input);
  const session = currentSession(c);
  if (body.expectedUserId !== session.userId) {
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  }
  const result = await prepareErasure(c.env.DB, session.id, session.userId);
  if (!result) throw new HTTPException(409, { message: "ERASURE_CONFLICT" });
  return result;
}

export async function commit(c: Ctx, input: unknown) {
  requireEnabled(c);
  recent(c);
  const body = v.parse(
    v.object({
      expectedUserId,
      requestId,
      workspaceIds: targetIds,
      confirmation: v.literal("DELETE"),
      secret,
    }),
    input,
  );
  const session = currentSession(c);
  if (body.expectedUserId !== session.userId) {
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  }
  const ledger = c.env.ERASURE_LEDGER;
  if (!ledger) throw new HTTPException(503);
  const userId = session.userId;
  const candidate = await c.env.DB.prepare(
    "select request_id from erasures where request_id=? and user_id=? and session_id=? and phase='authorized'",
  )
    .bind(body.requestId, userId, session.id)
    .all();
  if (!candidate.results.length) {
    throw new HTTPException(409, { message: "ERASURE_NOT_AUTHORIZED" });
  }
  const key = await tokenHash(userId);
  const created = await ledger.put(key, body.requestId, {
    httpMetadata: { contentType: "application/octet-stream" },
    onlyIf: { etagDoesNotMatch: "*" },
  });
  if (!created) throw new HTTPException(409, { message: "ERASURE_IN_PROGRESS" });
  const ok = await commitErasure(c.env.DB, {
    userId: session.userId,
    sessionId: session.id,
    requestId: body.requestId,
    workspaceIds: body.workspaceIds,
    secretHash: await tokenHash(body.secret),
  });
  if (!ok) {
    await ledger.delete(key);
    throw new HTTPException(409, { message: "ERASURE_NOT_AUTHORIZED" });
  }
  c.executionCtx.waitUntil(closeRooms(c.env, userId, body.workspaceIds));
  for (const name of ["session", "human", "challenge"]) cookie(c, name, "", 0);
  c.executionCtx.waitUntil(processErasures(c.env));
  return { status: "pending" as const };
}

export async function status(c: Ctx, input: unknown) {
  requireEnabled(c);
  const body = v.parse(v.object({ requestId, secret }), input);
  const state = await erasureStatus(c.env.DB, body.requestId, await tokenHash(body.secret));
  if (!state) throw new HTTPException(404, { message: "ERASURE_NOT_FOUND" });
  return { status: state };
}

export async function processErasures(env: Env) {
  if (!enabled(env)) return;
  if (!env.ERASURE_LEDGER || !env.FILES.list) throw new Error("ERASURE_STORAGE_UNAVAILABLE");
  for (let i = 0; i < 4; i++) {
    if (!(await drainErasure(env.DB, env.FILES))) break;
  }
}

// This bucket must not be rolled back with D1 or the attachment bucket.
// An uncertain commit requires reconciliation, never automatic reactivation.
export async function rejectRestoredAccount(c: Ctx, userId: string) {
  if (!erasureEnabled(c)) return;
  if (!c.env.ERASURE_LEDGER) throw new HTTPException(503);
  if (await c.env.ERASURE_LEDGER.get(await tokenHash(userId))) {
    throw new HTTPException(401, { message: "SESSION_EXPIRED" });
  }
}

async function closeRooms(env: Env, userId: string, workspaceIds: string[]) {
  const rooms = [
    deviceRoomName(userId),
    roomName({ userId, pageId: scopeRoom }),
    ...workspaceIds.map((workspaceId) => roomName({ userId, workspaceId, pageId: scopeRoom })),
  ];
  await Promise.allSettled(
    rooms.map((room) => postRoomNotification(env.PAGES, { room, path: "/erasure", body: userId })),
  );
}
