import { expect, it, vi } from "vite-plus/test";
vi.mock("@veylo/db", async () => {
  const { accounts, items } = await import("./api-mocks");
  return {
    D1AccountRepository: function () {
      return accounts;
    },
    D1ItemRepository: function () {
      return items;
    },
    reserveAttachment: vi.fn().mockResolvedValue("attempt-1"),
    finishAttachment: vi.fn().mockResolvedValue(undefined),
    deleteAttachmentObject: vi.fn(
      (_, bucket: { delete(key: string): Promise<void> }, key: string) => bucket.delete(key),
    ),
  };
});
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);
import { finishAttachment } from "@veylo/db";
import { type Envelope } from "@veylo/shared";
import {
  accounts,
  call,
  env,
  files,
  storedFile,
  registerFixtureHooks,
  session,
} from "./api.fixture";

registerFixtureHooks();

const validEnvelope = (prefix: string): Envelope => ({
  v: 1,
  iv: "AAAAAAAAAAAAAAAA",
  data: `${prefix}${"A".repeat(48)}`,
});

const validAvatarAsset = (vaultId: string, keyVersion = 1) => ({
  id: crypto.randomUUID(),
  vaultId,
  keyVersion,
  wrappedKey: { v: 1 as const, iv: "AAAAAAAAAAAAAAAA", data: "B".repeat(64) },
  content: { v: 1 as const, iv: "AAAAAAAAAAAAAAAA", data: "C".repeat(64) },
});

it("validates account avatar upload, retrieval, and deletion with R2 cleanup and account mismatch guards", async () => {
  const userId = session.userId;
  const notesVaultId = crypto.randomUUID();
  const asset = validAvatarAsset(notesVaultId, 1);

  // Rejects mismatched expectedUserId
  const mismatch = await call(
    "/account/avatar",
    { expectedUserId: crypto.randomUUID(), encryptedAvatar: validEnvelope("ref"), asset },
    "PUT",
  );
  expect(mismatch.status).toBe(400);

  // Rejects missing vault or stale keyVersion
  accounts.vault.mockResolvedValueOnce(undefined);
  expect(
    (
      await call(
        "/account/avatar",
        { expectedUserId: userId, encryptedAvatar: validEnvelope("ref"), asset },
        "PUT",
      )
    ).status,
  ).toBe(404);
  accounts.vault.mockResolvedValueOnce({
    id: notesVaultId,
    userId,
    kind: "notes",
    keyVersion: 2,
    deleted: false,
    writable: true,
  });
  expect(
    (
      await call(
        "/account/avatar",
        { expectedUserId: userId, encryptedAvatar: validEnvelope("ref"), asset },
        "PUT",
      )
    ).status,
  ).toBe(422);

  // Rolls back R2 object when D1 update rejects stale generation, and rejects R2 conflict
  accounts.vault.mockResolvedValue({
    id: notesVaultId,
    userId,
    kind: "notes",
    keyVersion: 1,
    deleted: false,
    writable: true,
  });
  files.put.mockResolvedValueOnce(null);
  expect(
    (
      await call(
        "/account/avatar",
        { expectedUserId: userId, encryptedAvatar: validEnvelope("ref"), asset },
        "PUT",
      )
    ).status,
  ).toBe(409);
  accounts.updateAccountAvatar.mockResolvedValueOnce({ updated: false });
  expect(
    (
      await call(
        "/account/avatar",
        { expectedUserId: userId, encryptedAvatar: validEnvelope("ref"), asset },
        "PUT",
      )
    ).status,
  ).toBe(422);
  expect(files.delete).toHaveBeenCalledTimes(1);

  // Initial upload without previousObjectKey
  accounts.updateAccountAvatar.mockResolvedValueOnce({ updated: true });
  expect(
    (
      await call(
        "/account/avatar",
        { expectedUserId: userId, encryptedAvatar: validEnvelope("ref"), asset },
        "PUT",
      )
    ).status,
  ).toBe(200);

  // Uploads avatar and deletes previous R2 object on replacement
  accounts.updateAccountAvatar.mockResolvedValueOnce({
    updated: true,
    previousObjectKey: `${userId}/avatar/old`,
  });
  const ok = await call(
    "/account/avatar",
    { expectedUserId: userId, encryptedAvatar: validEnvelope("ref"), asset },
    "PUT",
  );
  expect(ok.status).toBe(200);
  expect(files.delete).toHaveBeenCalledWith(`${userId}/avatar/old`);

  // /api/me returns encryptedAvatar when set
  accounts.account.mockResolvedValueOnce({
    id: userId,
    encryptedDisplayName: null,
    encryptedAvatar: validEnvelope("ref"),
    recoveryPublicKey: null,
  });
  accounts.hasDeviceGrant.mockResolvedValueOnce(false);
  const me = await call("/me", undefined, "GET");
  expect(me.status).toBe(200);
  expect(await me.json()).toHaveProperty("encryptedAvatar");

  // Deletes avatar and removes stored R2 object; rejects mismatched userId
  expect(
    (await call("/account/avatar", { expectedUserId: crypto.randomUUID() }, "DELETE")).status,
  ).toBe(400);
  accounts.deleteAccountAvatar.mockResolvedValueOnce({
    previousObjectKey: `${userId}/avatar/current`,
  });
  const removed = await call("/account/avatar", { expectedUserId: userId }, "DELETE");
  expect(removed.status).toBe(200);
  expect(files.delete).toHaveBeenCalledWith(`${userId}/avatar/current`);

  // Delete when no avatar exists succeeds cleanly
  accounts.deleteAccountAvatar.mockResolvedValueOnce({});
  expect((await call("/account/avatar", { expectedUserId: userId }, "DELETE")).status).toBe(200);

  // Reads personal avatar only when authorized, registered, and present in R2
  accounts.accountAvatarAttachment.mockResolvedValueOnce(undefined);
  expect((await call(`/account/avatar/${asset.id}`, undefined, "GET")).status).toBe(404);
  accounts.accountAvatarAttachment.mockResolvedValueOnce({
    objectKey: `${userId}/avatar/${asset.id}`,
    vaultId: notesVaultId,
  });
  files.get.mockResolvedValueOnce(null);
  expect((await call(`/account/avatar/${asset.id}`, undefined, "GET")).status).toBe(502);
  accounts.accountAvatarAttachment.mockResolvedValue({
    objectKey: `${userId}/avatar/${asset.id}`,
    vaultId: notesVaultId,
  });
  files.get.mockResolvedValueOnce(storedFile(JSON.stringify(asset)));
  const fetched = await call(`/account/avatar/${asset.id}`, undefined, "GET");
  expect(fetched.status).toBe(200);
  expect(await fetched.json()).toStrictEqual(asset);
  files.get.mockResolvedValueOnce(storedFile(JSON.stringify(asset)));
  expect(
    (await call(`/account/avatar/${asset.id}`, undefined, "GET", { "If-None-Match": '"etag"' }))
      .status,
  ).toBe(304);
  accounts.accountAvatarAttachment.mockResolvedValueOnce({ objectKey: "old" });
  files.get.mockResolvedValueOnce(storedFile(JSON.stringify(asset)));
  expect(
    (await call(`/account/avatar/${asset.id}`, undefined, "GET", { "If-None-Match": "*" })).status,
  ).toBe(404);
});

it("enforces workspace profile authorization, CAS conflicts, generation checks, and avatar boundaries", async () => {
  const workspaceId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const asset = validAvatarAsset(workspaceId, 2);

  // Rejects non-member (no vault access)
  accounts.vault.mockResolvedValueOnce(undefined);
  expect(
    (
      await call(
        `/workspaces/${workspaceId}/profile`,
        {
          keyVersion: 2,
          baseRevision: 0,
          revision: 1,
          ciphertext: validEnvelope("prof"),
          avatar: null,
        },
        "PUT",
      )
    ).status,
  ).toBe(403);

  // Rejects cross-workspace avatar IDOR
  accounts.vault.mockResolvedValue({
    id: workspaceId,
    userId: ownerId,
    kind: "workspace",
    keyVersion: 2,
    deleted: false,
    writable: false, // Viewer is still allowed to update own profile!
  });
  expect(
    (
      await call(
        `/workspaces/${workspaceId}/profile`,
        {
          keyVersion: 2,
          baseRevision: 0,
          revision: 1,
          ciphertext: validEnvelope("prof"),
          avatar: validAvatarAsset(crypto.randomUUID(), 2),
        },
        "PUT",
      )
    ).status,
  ).toBe(400);

  // Viewer updates own profile with avatar successfully
  accounts.upsertWorkspaceMemberProfile.mockResolvedValueOnce({
    ok: true,
    revision: 1,
    updatedAt: 1700000000000,
    previousObjectKey: `${ownerId}/profile-avatar/old`,
  });
  const updated = await call(
    `/workspaces/${workspaceId}/profile`,
    {
      keyVersion: 2,
      baseRevision: 0,
      revision: 1,
      ciphertext: validEnvelope("prof"),
      avatar: asset,
    },
    "PUT",
  );
  expect(updated.status).toBe(200);
  expect(await updated.json()).toStrictEqual({ ok: true, revision: 1, updatedAt: 1700000000000 });
  expect(files.delete).toHaveBeenCalledWith(`${ownerId}/profile-avatar/old`);

  // Returns 409 PROFILE_CONFLICT with current revision on concurrent update
  accounts.upsertWorkspaceMemberProfile.mockResolvedValueOnce({
    ok: false,
    reason: "conflict",
    revision: 3,
    keyVersion: 2,
  });
  const conflict = await call(
    `/workspaces/${workspaceId}/profile`,
    {
      keyVersion: 2,
      baseRevision: 1,
      revision: 2,
      ciphertext: validEnvelope("stale"),
      avatar: null,
    },
    "PUT",
  );
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toStrictEqual({
    error: "PROFILE_CONFLICT",
    revision: 3,
    keyVersion: 2,
  });

  // Returns 422 KEY_REFRESH_REQUIRED on stale generation
  accounts.upsertWorkspaceMemberProfile.mockResolvedValueOnce({
    ok: false,
    reason: "key_mismatch",
  });
  expect(
    (
      await call(
        `/workspaces/${workspaceId}/profile`,
        {
          keyVersion: 1,
          baseRevision: 0,
          revision: 1,
          ciphertext: validEnvelope("oldgen"),
          avatar: null,
        },
        "PUT",
      )
    ).status,
  ).toBe(422);

  // Returns 409 WORKSPACE_ROTATION_PENDING when paused
  accounts.upsertWorkspaceMemberProfile.mockResolvedValueOnce({
    ok: false,
    reason: "rotation_pending",
  });
  expect(
    (
      await call(
        `/workspaces/${workspaceId}/profile`,
        {
          keyVersion: 2,
          baseRevision: 1,
          revision: 2,
          ciphertext: validEnvelope("paused"),
          avatar: null,
        },
        "PUT",
      )
    ).status,
  ).toBe(409);

  // Non-owner member list includes member profile when present
  const targetUserId = crypto.randomUUID();
  const memberWithProfile = {
    id: crypto.randomUUID(),
    userId: targetUserId,
    role: "editor",
    profile: {
      keyVersion: 2,
      revision: 1,
      ciphertext: validEnvelope("prof"),
      avatarId: asset.id,
      updatedAt: 1700000000000,
    },
  };
  accounts.listWorkspaceMembers.mockResolvedValueOnce([memberWithProfile]);
  const memberListResp = await call(`/workspaces/${workspaceId}/members`, undefined, "GET");
  expect(memberListResp.status).toBe(200);
  expect(await memberListResp.json()).toStrictEqual([
    { userId: targetUserId, role: "editor", profile: memberWithProfile.profile },
  ]);

  // Member avatar fetch enforces membership and active avatar binding
  accounts.workspaceMemberAvatarAttachment.mockResolvedValueOnce(undefined);
  expect(
    (
      await call(
        `/workspaces/${workspaceId}/members/${targetUserId}/avatar/${asset.id}`,
        undefined,
        "GET",
      )
    ).status,
  ).toBe(404);
  accounts.workspaceMemberAvatarAttachment
    .mockResolvedValueOnce({ objectKey: `${ownerId}/profile-avatar/${asset.id}` })
    .mockResolvedValueOnce({ objectKey: `${ownerId}/profile-avatar/${asset.id}` });
  files.get.mockResolvedValueOnce(storedFile(JSON.stringify(asset)));
  const avatarResp = await call(
    `/workspaces/${workspaceId}/members/${targetUserId}/avatar/${asset.id}`,
    undefined,
    "GET",
  );
  expect(avatarResp.status).toBe(200);
  expect(await avatarResp.json()).toStrictEqual(asset);
});

it("removes only orphaned profile avatars after departure", async () => {
  env.WORKSPACE_DEPARTURE_REVIEW = "1";
  const id = crypto.randomUUID();
  const stale = { id: crypto.randomUUID(), objectKey: "stale" };
  const retained = { id: crypto.randomUUID(), objectKey: "retained" };
  accounts.workspaceProfileAvatarKeys
    .mockResolvedValueOnce([stale, retained])
    .mockResolvedValueOnce([retained]);
  accounts.leaveWorkspace.mockResolvedValueOnce(true);
  expect(
    (await call(`/workspaces/${id}/members/${crypto.randomUUID()}`, {}, "DELETE")).status,
  ).toBe(200);
  expect(accounts.removeOrphanedProfileAttachments).toHaveBeenCalledWith(id, [
    stale.id,
    retained.id,
  ]);
  expect(files.delete.mock.calls).toStrictEqual([[stale.objectKey]]);
});

it("rolls back only uncommitted profile avatars and finishes each reservation", async () => {
  const id = crypto.randomUUID();
  accounts.vault.mockResolvedValue({ userId: session.userId, kind: "workspace", deleted: false });
  const update = () =>
    call(
      `/workspaces/${id}/profile`,
      {
        keyVersion: 1,
        baseRevision: 0,
        revision: 1,
        ciphertext: validEnvelope("prof"),
        avatar: validAvatarAsset(id),
      },
      "PUT",
    );
  vi.mocked(finishAttachment).mockClear();
  files.put.mockResolvedValueOnce(null);
  expect((await update()).status).toBe(409);
  expect(finishAttachment).not.toHaveBeenCalled();
  env.ACCOUNT_ERASURE = "review";
  env.ERASURE_LEDGER = { ...files, get: async () => null };
  files.put.mockResolvedValueOnce(null);
  expect((await update()).status).toBe(409);
  expect(finishAttachment).toHaveBeenCalledTimes(1);
  expect(files.delete).not.toHaveBeenCalled();
  expect(accounts.upsertWorkspaceMemberProfile).not.toHaveBeenCalled();
  accounts.upsertWorkspaceMemberProfile.mockResolvedValueOnce({ ok: false, reason: "forbidden" });
  expect((await update()).status).toBe(403);
  expect(finishAttachment).toHaveBeenCalledTimes(2);
  accounts.upsertWorkspaceMemberProfile.mockResolvedValueOnce({
    ok: true,
    revision: 1,
    updatedAt: 1700000000000,
  });
  expect((await update()).status).toBe(200);
  expect(finishAttachment).toHaveBeenCalledTimes(3);
  expect(files.delete.mock.calls).toStrictEqual([[files.put.mock.calls[2][0]]]);
});

it("distinguishes missing storage from membership lost during an avatar read", async () => {
  const id = crypto.randomUUID();
  const avatar = validAvatarAsset(id);
  const path = `/workspaces/${id}/members/${crypto.randomUUID()}/avatar/${avatar.id}`;
  const record = { objectKey: "avatar" };
  accounts.workspaceMemberAvatarAttachment
    .mockResolvedValueOnce(record)
    .mockResolvedValueOnce(record)
    .mockResolvedValueOnce(undefined);
  expect((await call(path)).status).toBe(502);
  files.get.mockResolvedValueOnce(storedFile(JSON.stringify(avatar)));
  expect((await call(path, undefined, "GET", { "If-None-Match": "*" })).status).toBe(404);
});
