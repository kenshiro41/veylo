import { it, expect } from "vite-plus/test";
import { d1 } from "../../../tests/fixtures/d1";
import {
  workspaceJoin,
  registerFixtureHooks,
  register,
  accounts,
  items,
  mutation,
  rotation,
} from "./db.fixture";
import {
  reserveAttachment,
  deleteAttachmentObject,
  finishAttachment,
  prepareErasure,
  commitErasure,
  erasureStatus,
  drainErasure,
  D1AccountRepository,
  D1PushRepository,
  database,
  schema,
  eq,
} from "./index";
registerFixtureHooks();
function failDeletionOf(objectKey: string) {
  return async (key: string) => {
    if (key === objectKey) throw new Error("offline");
  };
}
async function maxCursor() {
  return (await d1.prepare("select max(cursor) as c from sync_events").all<{ c: number }>())
    .results[0].c;
}
async function prepare(user: Awaited<ReturnType<typeof register>>) {
  const userId = user.bundle.id;
  const request = await prepareErasure(d1, user.sessionHash, userId);
  if (!request) throw new Error("not prepared");
  const db = new D1AccountRepository(d1, user.sessionHash);
  const next = { ...rotation(user), erasureRequestId: request.requestId };
  expect(await db.rotateSession({ ...next, nextId: user.sessionHash })).toBe(false);
  const input = { ...request, userId, sessionId: next.nextId, secretHash: "digest" };
  expect(await commitErasure(d1, { ...input, sessionId: user.sessionHash })).toBe(false);
  expect(await db.rotateSession(next)).toBe(true);
  return input;
}
it("revokes immediately, resumes after an R2 failure and never reuses a published cursor", async () => {
  const other = await register();
  const user = await register();
  const userId = user.bundle.id;
  const vaultId = user.bundle.vaults[0].id;
  const id = crypto.randomUUID();
  const objectKey = userId + "/" + id;
  await accounts.addAttachment({ id, userId, vaultId, objectKey, createdAt: Date.now() });
  const secondId = crypto.randomUUID();
  await accounts.addAttachment({
    id: secondId,
    userId,
    vaultId,
    objectKey: userId + "/" + secondId,
    createdAt: Date.now(),
  });
  await items.push(userId, mutation(vaultId));
  const share = crypto.randomUUID();
  expect(
    await accounts.createShare({
      id: share,
      userId,
      vaultId,
      pageId: crypto.randomUUID(),
      createdAt: Date.now(),
      expiresAt: null,
      envelope: user.bundle.vaults[0].master,
    }),
  ).toBe(true);
  const last = await maxCursor();
  const push = new D1PushRepository(d1);
  expect(
    await push.subscribe(
      { id: user.sessionHash, userId, deviceId: user.deviceId },
      { endpoint: "https://fcm.googleapis.com/wp/erasure", auth: "secret", p256dh: "public" },
    ),
  ).toBe(true);
  const input = await prepare(user);
  expect(await commitErasure(d1, input)).toBe(true);
  expect(
    await database(d1)
      .select()
      .from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.userId, userId)),
  ).toStrictEqual([]);
  expect(await accounts.share(share)).toBeUndefined();
  expect(await commitErasure(d1, input)).toBe(false);
  await expect(
    new D1AccountRepository(d1, input.sessionId).assertAuthorized(userId),
  ).rejects.toThrow("SESSION_EXPIRED");
  expect(await erasureStatus(d1, input.requestId, "wrong")).toBeNull();
  await expect(
    drainErasure(d1, {
      delete: failDeletionOf(objectKey),
    }),
  ).rejects.toThrow("offline");
  expect(await erasureStatus(d1, input.requestId, input.secretHash)).toBe("pending");
  await d1.prepare("update erasures set retry_at=0 where user_id=?").bind(userId).run();
  const deleted: string[] = [];
  for (let i = 0; i < 5; i++) {
    await drainErasure(d1, {
      delete: async (key) => {
        deleted.push(key);
      },
    });
  }
  expect(deleted).toStrictEqual([objectKey]);
  expect(await erasureStatus(d1, input.requestId, input.secretHash)).toBe("complete");
  expect(await accounts.account(userId)).toBeUndefined();
  await new D1AccountRepository(d1, other.sessionHash).assertAuthorized(other.bundle.id);
  await items.push(other.bundle.id, mutation(other.bundle.vaults[0].id));
  expect(await maxCursor()).toBeGreaterThan(last);
});
it("requires exact owner confirmation and rejects concurrent invitations", async () => {
  const user = await register();
  const userId = user.bundle.id;
  const vault = user.bundle.vaults[0];
  const id = crypto.randomUUID();
  await accounts.createWorkspace(userId, {
    id,
    ownerId: userId,
    metadata: vault.master,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  });
  const input = await prepare(user);
  expect(input.workspaceIds).toStrictEqual([id]);
  expect(await commitErasure(d1, { ...input, workspaceIds: [] })).toBe(false);
  await accounts.addInvitation({
    id: crypto.randomUUID(),
    workspaceId: id,
    tokenHash: "token",
    encryptedKey: vault.master,
    expiresAt: Date.now() + 60000,
  });
  expect(await commitErasure(d1, input)).toBe(false);
  await new D1AccountRepository(d1, input.sessionId).assertAuthorized(userId);
});

it("protects a former member's contributions until the owner confirms erasure", async () => {
  const owner = await register();
  const member = await register();
  const userId = owner.bundle.id;
  const vault = owner.bundle.vaults[0];
  const id = crypto.randomUUID();
  await accounts.createWorkspace(userId, {
    id,
    ownerId: userId,
    metadata: vault.master,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  });
  const invite = {
    id: crypto.randomUUID(),
    workspaceId: id,
    tokenHash: "join",
    encryptedKey: vault.master,
    expiresAt: Date.now() + 60000,
  };
  await accounts.addInvitation(invite);
  const join = workspaceJoin(member.bundle);
  expect(await accounts.joinWorkspace(member.bundle.id, invite.id, invite.tokenHash, join)).toBe(
    true,
  );
  expect(await prepareErasure(d1, member.sessionHash, member.bundle.id)).toBeNull();
  expect(await prepareErasure(d1, owner.sessionHash, userId)).toBeNull();
  await items.push(userId, mutation(id), member.bundle.id);
  const asset = {
    id: crypto.randomUUID(),
    userId,
    vaultId: id,
    objectKey: userId + "/shared",
    createdAt: Date.now(),
  };
  await accounts.addAttachment(asset, 1, member.bundle.id);
  expect(await accounts.leaveWorkspace(member.bundle.id, id, join.membershipId)).toBe(true);
  expect(await commitErasure(d1, await prepare(member))).toBe(true);
  const removed: string[] = [];
  const files = {
    delete: async (key: string) => {
      removed.push(key);
    },
  };
  await drainErasure(d1, files);
  expect(removed).toStrictEqual([]);
  expect(await accounts.attachment(asset.id)).toBeDefined();
  const input = await prepare(owner);
  const attempt = await reserveAttachment(d1, userId, asset.objectKey);
  expect(await commitErasure(d1, input)).toBe(true);
  expect(await drainErasure(d1, files)).toBe(false);
  await expect(reserveAttachment(d1, userId, asset.objectKey)).rejects.toThrow("SESSION_EXPIRED");
  await finishAttachment(d1, attempt);
  for (let i = 0; i < 4; i++) {
    await drainErasure(d1, files);
  }
  expect(removed).toStrictEqual([asset.objectKey]);
  expect(await erasureStatus(d1, input.requestId, input.secretHash)).toBe("complete");
});

it("quarantines inconsistent registration and unresolved objects instead of declaring completion", async () => {
  const user = await register();
  const userId = user.bundle.id;
  const id = crypto.randomUUID();
  await accounts.addAttachment({
    id,
    userId,
    vaultId: user.bundle.vaults[0].id,
    objectKey: "foreign/" + id,
    createdAt: Date.now(),
  });
  const input = await prepare(user);
  expect(await commitErasure(d1, input)).toBe(true);
  const files = {
    delete: async () => {
      throw new Error("unsafe delete");
    },
    list: async () => ({ objects: [{}] }),
  };
  await expect(drainErasure(d1, files)).rejects.toThrow("ERASURE_OWNERSHIP");
  await d1.prepare("delete from attachments where id=?").bind(id).run();
  await d1.prepare("update erasures set retry_at=0 where user_id=?").bind(userId).run();
  await expect(drainErasure(d1, files)).rejects.toThrow("ERASURE_UNRESOLVED_OBJECT");
  expect(await erasureStatus(d1, input.requestId, input.secretHash)).toBe("pending");
});
it("rejects a stale request even with a fresh approved session and leaves writes enabled", async () => {
  const user = await register();
  const input = await prepare(user);
  await d1
    .prepare(
      "update erasures set expires_at=cast(unixepoch('subsec')*1000 as integer) where request_id=?",
    )
    .bind(input.requestId)
    .run();
  expect(await commitErasure(d1, input)).toBe(false);
  await new D1AccountRepository(d1, input.sessionId).assertAuthorized(input.userId);
  expect(await erasureStatus(d1, input.requestId, input.secretHash)).toBeNull();
});

it("reclaims a finished PUT after registration inspection failed without waiting for an active upload", async () => {
  const user = await register();
  const userId = user.bundle.id;
  const key = userId + "/" + crypto.randomUUID();
  const attempt = await reserveAttachment(d1, userId, key);
  await finishAttachment(d1, attempt, "retry");
  const input = await prepare(user);
  expect(await commitErasure(d1, input)).toBe(true);
  const removed: string[] = [];
  expect(
    await drainErasure(d1, {
      delete: async (objectKey) => {
        removed.push(objectKey);
      },
    }),
  ).toBe(true);
  expect(removed).toStrictEqual([key]);
  await drainErasure(d1, { delete: async () => {} });
});

it("drains failed avatar deletions immediately and forgets successful ones", async () => {
  const user = await register();
  const userId = user.bundle.id;
  const vault = user.bundle.vaults[0];
  const db = new D1AccountRepository(d1, user.sessionHash);
  const keys: string[] = [];
  for (let i = 0; i < 2; i++) {
    const avatarId = crypto.randomUUID();
    const objectKey = userId + "/avatar/" + avatarId;
    keys.push(objectKey);
    await db.updateAccountAvatar(userId, {
      avatarId,
      objectKey,
      vaultId: vault.id,
      keyVersion: 1,
      bytes: 512,
      encryptedAvatar: vault.master,
    });
  }
  await db.deleteAccountAvatar(userId);
  await deleteAttachmentObject(
    d1,
    {
      delete: async () => {
        throw new Error("offline");
      },
    },
    keys[0],
  );
  await deleteAttachmentObject(d1, { delete: async () => {} }, keys[1]);
  const input = await prepare(user);
  expect(await commitErasure(d1, input)).toBe(true);
  const removed: string[] = [];
  const files = {
    delete: async (key: string) => {
      removed.push(key);
    },
  };
  for (let i = 0; i < 5; i++) await drainErasure(d1, files);
  expect(removed).toStrictEqual([keys[0]]);
  expect(await erasureStatus(d1, input.requestId, input.secretHash)).toBe("complete");
});
