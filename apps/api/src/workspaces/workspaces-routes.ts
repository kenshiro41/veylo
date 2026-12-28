import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { tokenHash } from "@veylo/auth";
import { idSchema, isRecord } from "@veylo/shared";
import { keyHistoryGenerationParamSchema } from "@veylo/shared/key-history";
import {
  invitationTokenSchema,
  workspaceCreateSchema,
  workspaceInvitationCreateSchema,
  workspaceInvitationHistorySchema,
  workspaceJoinSchema,
  workspaceMemberUpdateSchema,
  workspaceStopSharingSchema,
  workspaceUpdateSchema,
} from "@veylo/shared/requests";
import { currentSession, type AppEnv, type Ctx, accounts, recent } from "../context";
import { requireWorkspaceOwner, requireCurrentAccess } from "./workspace-access";
import { notifyWorkspace } from "./workspace-notification";
import {
  cleanupOrphanedProfileAvatars,
  getWorkspaceMemberAvatarHandler,
  updateWorkspaceProfileHandler,
} from "./workspace-profile";
import {
  claimWorkspaceGrantHandler,
  listWorkspaceRecipientsHandler,
  rotateWorkspaceHandler,
  workspaceGrantOptionsHandler,
  workspaceCheckpointHandler,
} from "./workspace-rotation";
import {
  createWorkspaceInvitation,
  joinWorkspace,
  stopWorkspaceSharing,
} from "./workspace-sharing";

export const workspacesRoutes = new Hono<AppEnv>();

function requireWorkspaceGeneration(body: unknown) {
  if (isRecord(body) && !("keyVersion" in body)) {
    throw new HTTPException(409, { message: "CLIENT_UPDATE_REQUIRED" });
  }
  return body;
}
function requireWorkspaceJoinClient(body: unknown) {
  if (isRecord(body) && (!("keyVersion" in body) || !("membershipId" in body))) {
    throw new HTTPException(409, { message: "CLIENT_UPDATE_REQUIRED" });
  }
  return body;
}
workspacesRoutes.get("/api/workspaces", async (c) => {
  const { userId } = currentSession(c);
  return c.json(await accounts(c).listWorkspaces(userId));
});

workspacesRoutes.get("/api/workspaces/:id/history/:generation", async (c) => {
  const id = v.parse(idSchema, c.req.param("id"));
  const generation = v.parse(keyHistoryGenerationParamSchema, c.req.param("generation"));
  return c.json(await accounts(c).workspaceKeyHistory(currentSession(c).userId, id, generation));
});

workspacesRoutes.get("/api/workspaces/:id/members", async (c) => {
  const id = v.parse(idSchema, c.req.param("id"));
  const userId = currentSession(c).userId;
  const db = accounts(c);
  const vault = await db.vault(userId, id);
  if (vault?.kind !== "workspace" || vault.deleted) throw new HTTPException(403);
  const members = await db.listWorkspaceMembers(userId, id);
  return c.json(
    vault.userId === userId
      ? members
      : members.map(({ userId: memberUserId, role, profile }) => ({
          userId: memberUserId,
          role,
          ...(profile ? { profile } : {}),
        })),
  );
});
workspacesRoutes.put("/api/workspaces/:id/profile", updateWorkspaceProfileHandler);
workspacesRoutes.get(
  "/api/workspaces/:id/members/:userId/avatar/:avatarId",
  getWorkspaceMemberAvatarHandler,
);
workspacesRoutes.put("/api/workspaces/:id/members/:memberId", async (c) => {
  const id = v.parse(idSchema, c.req.param("id"));
  const memberId = v.parse(idSchema, c.req.param("memberId"));
  const { role } = v.parse(workspaceMemberUpdateSchema, await c.req.json());
  const userId = await requireWorkspaceOwner(c, id);
  if (!(await accounts(c).changeWorkspaceRole(userId, id, memberId, role))) {
    throw new HTTPException(404);
  }
  c.executionCtx.waitUntil(notifyWorkspace(c, id));
  return c.json({ ok: true });
});
workspacesRoutes.delete("/api/workspaces/:id/members/:memberId", async (c) => {
  if (c.env.WORKSPACE_DEPARTURE_REVIEW !== "1") throw new HTTPException(404);
  recent(c);
  const id = v.parse(idSchema, c.req.param("id"));
  const memberId = v.parse(idSchema, c.req.param("memberId"));
  const userId = currentSession(c).userId;
  const avatarCandidates = await accounts(c).workspaceProfileAvatarKeys(id, userId);
  if (!(await accounts(c, true).leaveWorkspace(userId, id, memberId))) {
    throw new HTTPException(404);
  }
  c.executionCtx.waitUntil(
    Promise.all([
      notifyWorkspace(c, id, true),
      notifyWorkspace(c),
      cleanupOrphanedProfileAvatars(c, id, avatarCandidates),
    ]),
  );
  return c.json({ ok: true });
});

workspacesRoutes.post("/api/workspaces", async (c) => {
  const workspace = v.parse(workspaceCreateSchema, await c.req.json());
  const userId = currentSession(c).userId;
  if (workspace.ownerId !== userId) throw new HTTPException(400);
  const db = accounts(c);
  await requireCurrentAccess(db, userId, workspace.access);
  if (!(await db.createWorkspace(userId, workspace))) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
  return c.json({ ...workspace, keyVersion: 1, role: "editor" }, 201);
});
workspacesRoutes.put("/api/workspaces/:id", async (c) => {
  const id = v.parse(idSchema, c.req.param("id"));
  const input = v.parse(workspaceUpdateSchema, requireWorkspaceGeneration(await c.req.json()));
  const userId = currentSession(c).userId;
  const db = accounts(c);
  const vault = await db.vault(userId, id);
  if (
    !vault ||
    vault.deleted ||
    vault.userId !== userId ||
    !["notes", "workspace"].includes(vault.kind)
  ) {
    throw new HTTPException(403);
  }
  if (vault.keyVersion !== input.keyVersion || !(await db.renameWorkspace(userId, id, input))) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
  c.executionCtx.waitUntil(notifyWorkspace(c, vault.kind === "workspace" ? id : undefined));
  return c.json({ ok: true });
});
workspacesRoutes.post("/api/workspaces/:id/stop-sharing", async (c) => {
  recent(c);
  const id = v.parse(idSchema, c.req.param("id"));
  const input = v.parse(workspaceStopSharingSchema, await c.req.json());
  const userId = currentSession(c).userId;
  const avatarCandidates = await accounts(c).workspaceProfileAvatarKeys(id);
  await stopWorkspaceSharing({ db: accounts(c), recentDb: accounts(c, true) }, userId, id, input);
  c.executionCtx.waitUntil(
    Promise.all([notifyWorkspace(c, id), cleanupOrphanedProfileAvatars(c, id, avatarCandidates)]),
  );
  return c.json({ ok: true });
});
function reviewKeyDistribution(handler: (c: Ctx) => Promise<Response>) {
  return (c: Ctx) => {
    if (c.env.WORKSPACE_KEY_DISTRIBUTION !== "review") throw new HTTPException(404);
    return handler(c);
  };
}

workspacesRoutes.get("/api/workspaces/recovery", async (c) => {
  if (c.env.RECOVERY_MANAGEMENT !== "review") throw new HTTPException(404);
  recent(c);
  // The account CAS still rejects an omitted wrap if distribution was disabled after enrollment.
  if (c.env.WORKSPACE_KEY_DISTRIBUTION !== "review") return c.json([]);
  return c.json(await accounts(c, true).ownerRecoveryWraps(currentSession(c).userId));
});

workspacesRoutes.get(
  "/api/workspaces/:id/recipients",
  reviewKeyDistribution(listWorkspaceRecipientsHandler),
);
workspacesRoutes.get(
  "/api/workspaces/:id/checkpoints/:generation",
  reviewKeyDistribution(workspaceCheckpointHandler),
);
workspacesRoutes.post("/api/workspaces/:id/rotate", reviewKeyDistribution(rotateWorkspaceHandler));
workspacesRoutes.post(
  "/api/workspaces/:id/grant/options",
  reviewKeyDistribution(workspaceGrantOptionsHandler),
);
workspacesRoutes.post(
  "/api/workspaces/:id/grant",
  reviewKeyDistribution(claimWorkspaceGrantHandler),
);

workspacesRoutes.get("/api/workspaces/:id/invitations", async (c) => {
  const workspaceId = v.parse(idSchema, c.req.param("id"));
  const userId = await requireWorkspaceOwner(c, workspaceId);
  return c.json(await accounts(c).listWorkspaceInvitations(userId, workspaceId));
});
workspacesRoutes.post("/api/workspaces/:id/invitations", async (c) => {
  const workspaceId = v.parse(idSchema, c.req.param("id"));
  const input = v.parse(workspaceInvitationCreateSchema, await c.req.json());
  const userId = await requireWorkspaceOwner(c, workspaceId);
  return c.json(await createWorkspaceInvitation(accounts(c), userId, workspaceId, input), 201);
});
workspacesRoutes.delete("/api/workspaces/:id/invitations/:invitationId", async (c) => {
  const workspaceId = v.parse(idSchema, c.req.param("id"));
  const id = v.parse(idSchema, c.req.param("invitationId"));
  const userId = await requireWorkspaceOwner(c, workspaceId);
  await accounts(c).cancelWorkspaceInvitation(userId, workspaceId, id);
  return c.json({ ok: true });
});
workspacesRoutes.post("/api/workspaces/invitations/preview", async (c) => {
  const { id, token } = v.parse(invitationTokenSchema, await c.req.json());
  const invitation = await accounts(c).invitation(
    id,
    await tokenHash(token),
    currentSession(c).userId,
  );
  if (!invitation) throw new HTTPException(404, { message: "INVITATION_EXPIRED" });
  return c.json(invitation);
});
workspacesRoutes.post("/api/workspaces/invitations/history", async (c) => {
  const { id, token, keyVersion, atOrBelow } = v.parse(
    workspaceInvitationHistorySchema,
    await c.req.json(),
  );
  const segments = await accounts(c).invitationKeyHistory(currentSession(c).userId, {
    id,
    hash: await tokenHash(token),
    keyVersion,
    atOrBelow,
  });
  if (segments.length === 0) throw new HTTPException(404, { message: "INVITATION_EXPIRED" });
  return c.json(segments);
});
workspacesRoutes.post("/api/workspaces/join", async (c) => {
  const input = v.parse(workspaceJoinSchema, requireWorkspaceJoinClient(await c.req.json()));
  await joinWorkspace(accounts(c), currentSession(c).userId, input);
  return c.json({ ok: true });
});
