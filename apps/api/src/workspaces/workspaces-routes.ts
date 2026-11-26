import type { Request as WorkerRequest } from "@cloudflare/workers-types";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod"; // The internal Durable Object fetch uses the Worker's Request constructor.
import { tokenHash } from "@veylo/auth";
import {
  requireValue,
  idSchema,
  workspaceSchema,
  workspaceAccessSchema,
  workspaceRoleSchema,
  envelopeSchema,
} from "@veylo/shared";
import {
  currentSession,
  type AppEnv,
  type Ctx,
  accounts,
  recent,
  invitationTokenSchema,
} from "../context";
import { logFailure } from "../observability/log-failure";
import { roomName, scopeRoom } from "../sync/page-room";
declare const Request: typeof WorkerRequest;
export const workspacesRoutes = new Hono<AppEnv>();
workspacesRoutes.get("/api/workspaces", async (c) =>
  c.json(await accounts(c).listWorkspaces(currentSession(c).userId)),
);
async function requireWorkspaceOwner(c: Ctx, id: string) {
  const userId = currentSession(c).userId;
  const vault = await accounts(c).vault(userId, id);
  if (vault?.kind !== "workspace" || vault.userId !== userId || vault.deleted)
    throw new HTTPException(403);
  return userId;
}
workspacesRoutes.get("/api/workspaces/:id/members", async (c) => {
  const id = idSchema.parse(c.req.param("id"));
  const userId = await requireWorkspaceOwner(c, id);
  return c.json(await accounts(c).listWorkspaceMembers(userId, id));
});
workspacesRoutes.put("/api/workspaces/:id/members/:memberId", async (c) => {
  const id = idSchema.parse(c.req.param("id"));
  const memberId = idSchema.parse(c.req.param("memberId"));
  const { role } = z.object({ role: workspaceRoleSchema }).parse(await c.req.json());
  const userId = await requireWorkspaceOwner(c, id);
  if (!(await accounts(c).changeWorkspaceRole(userId, id, memberId, role)))
    throw new HTTPException(404);
  c.executionCtx.waitUntil(notifyWorkspace(c, id));
  return c.json({ ok: true });
});
async function validAccess(c: Ctx, access: z.infer<typeof workspaceAccessSchema>) {
  const account = await accounts(c).account(currentSession(c).userId);
  const vault = requireValue(account).bundle.vaults.find(
    (v) => v.id === access.vaultId && v.kind === "notes",
  );
  if (!vault || ![vault, ...vault.previous].some((v) => v.keyVersion === access.keyVersion))
    throw new HTTPException(400, { message: "INVALID_WORKSPACE_KEY" });
}
workspacesRoutes.post("/api/workspaces", async (c) => {
  const workspace = workspaceSchema
    .pick({ id: true, ownerId: true })
    .extend({ access: workspaceAccessSchema, metadata: envelopeSchema })
    .parse(await c.req.json());
  const userId = currentSession(c).userId;
  if (workspace.ownerId !== userId) throw new HTTPException(400);
  await validAccess(c, workspace.access);
  await accounts(c).createWorkspace(userId, workspace);
  return c.json({ ...workspace, keyVersion: 1, role: "editor" }, 201);
});
workspacesRoutes.put("/api/workspaces/:id", async (c) => {
  const id = idSchema.parse(c.req.param("id"));
  const { metadata } = z.object({ metadata: envelopeSchema }).parse(await c.req.json());
  const userId = currentSession(c).userId;
  const vault = await accounts(c).vault(userId, id);
  if (!vault || vault.userId !== userId || !["notes", "workspace"].includes(vault.kind))
    throw new HTTPException(403);
  await accounts(c).renameWorkspace(userId, id, metadata);
  c.executionCtx.waitUntil(notifyWorkspace(c, vault.kind === "workspace" ? id : undefined));
  return c.json({ ok: true });
});
workspacesRoutes.post("/api/workspaces/:id/stop-sharing", async (c) => {
  recent(c);
  const id = idSchema.parse(c.req.param("id"));
  const { access, metadata, baseVersion } = z
    .object({
      access: workspaceAccessSchema,
      metadata: envelopeSchema,
      baseVersion: z.number().int().min(1).max(100),
    })
    .parse(await c.req.json());
  const userId = currentSession(c).userId;
  const vault = await accounts(c).vault(userId, id);
  if (!vault || vault.userId !== userId || vault.kind !== "workspace" || vault.deleted)
    throw new HTTPException(403);
  await validAccess(c, access);
  if (
    !(await accounts(c, true).stopSharing(
      userId,
      { id, ownerId: userId, access, metadata },
      baseVersion,
    ))
  )
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  c.executionCtx.waitUntil(notifyWorkspace(c, id));
  return c.json({ ok: true });
});
async function notifyWorkspace(c: Ctx, workspaceId?: string) {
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
workspacesRoutes.post("/api/workspaces/:id/invitations", async (c) => {
  const workspaceId = idSchema.parse(c.req.param("id"));
  const { id, token, encryptedKey, keyVersion, role } = invitationTokenSchema
    .extend({
      encryptedKey: envelopeSchema,
      keyVersion: z.number().int().positive().default(1),
      role: workspaceRoleSchema.default("editor"),
    })
    .parse(await c.req.json());
  const userId = await requireWorkspaceOwner(c, workspaceId);
  const expiresAt = Date.now() + 7 * 86400000;
  const result = await accounts(c).addInvitation(
    { id, workspaceId, tokenHash: await tokenHash(token), encryptedKey, expiresAt, role },
    keyVersion,
    userId,
  );
  if (result.meta.changes !== 1) throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ expiresAt }, 201);
});
workspacesRoutes.post("/api/workspaces/invitations/preview", async (c) => {
  const { id, token } = invitationTokenSchema.parse(await c.req.json());
  const invitation = await accounts(c).invitation(id, await tokenHash(token));
  if (!invitation) throw new HTTPException(404, { message: "INVITATION_EXPIRED" });
  return c.json(invitation);
});
workspacesRoutes.post("/api/workspaces/join", async (c) => {
  const { id, token, access } = invitationTokenSchema
    .extend({ access: workspaceAccessSchema })
    .parse(await c.req.json());
  await validAccess(c, access);
  if (
    !(await accounts(c).joinWorkspace(currentSession(c).userId, id, await tokenHash(token), access))
  )
    throw new HTTPException(409, { message: "INVITATION_UNAVAILABLE" });
  return c.json({ ok: true });
});
