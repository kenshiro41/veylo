import { expect, it } from "vite-plus/test";
import { type Envelope, type Workspace } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import { accounts, register, registerFixtureHooks, workspaceJoin } from "./db.fixture";
import { D1AccountRepository } from "./index";

registerFixtureHooks();

const fakeEnvelope = (tag: string): Envelope => ({
  v: 1,
  iv: "AAAAAAAAAAAAAAAA",
  data: `${tag}${"B".repeat(40)}`,
});

async function createSharedWorkspaceWithMembers() {
  const owner = await register();
  const editor = await register();
  const viewer = await register();
  const outsider = await register();
  const ownerVault = owner.bundle.vaults[0];
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    ownerId: owner.bundle.id,
    metadata: ownerVault.master,
    access: { vaultId: ownerVault.id, keyVersion: 1, wrappedKey: ownerVault.master },
  };
  await accounts.createWorkspace(owner.bundle.id, workspace);

  const editorMembershipId = crypto.randomUUID();
  const viewerMembershipId = crypto.randomUUID();
  const editorInviteId = crypto.randomUUID();
  await accounts.addInvitation({
    id: editorInviteId,
    workspaceId: workspace.id,
    tokenHash: "editor-token",
    encryptedKey: ownerVault.master,
    expiresAt: Date.now() + 60_000,
    role: "editor",
  });
  await accounts.joinWorkspace(
    editor.bundle.id,
    editorInviteId,
    "editor-token",
    workspaceJoin(editor.bundle, 1, editorMembershipId),
  );

  const viewerInviteId = crypto.randomUUID();
  await accounts.addInvitation({
    id: viewerInviteId,
    workspaceId: workspace.id,
    tokenHash: "viewer-token",
    encryptedKey: ownerVault.master,
    expiresAt: Date.now() + 60_000,
    role: "viewer",
  });
  await accounts.joinWorkspace(
    viewer.bundle.id,
    viewerInviteId,
    "viewer-token",
    workspaceJoin(viewer.bundle, 1, viewerMembershipId),
  );

  return {
    owner,
    editor,
    viewer,
    outsider,
    workspace,
    editorMembershipId,
    viewerMembershipId,
  };
}

it("updates, replaces, reads, and deletes personal account avatars within the owner boundary", async () => {
  const alice = await register();
  const bob = await register();
  const aliceDb = new D1AccountRepository(d1, alice.sessionHash);
  const bobDb = new D1AccountRepository(d1, bob.sessionHash);
  const vault = alice.bundle.vaults[0];
  const firstAvatarId = crypto.randomUUID();
  const secondAvatarId = crypto.randomUUID();

  const first = await aliceDb.updateAccountAvatar(alice.bundle.id, {
    encryptedAvatar: fakeEnvelope("first"),
    avatarId: firstAvatarId,
    vaultId: vault.id,
    keyVersion: 1,
    objectKey: `${alice.bundle.id}/avatar/${firstAvatarId}`,
    bytes: 512,
  });
  expect(first).toStrictEqual({ updated: true, previousObjectKey: undefined });
  expect(await aliceDb.accountAvatarAttachment(alice.bundle.id, firstAvatarId)).toStrictEqual({
    objectKey: `${alice.bundle.id}/avatar/${firstAvatarId}`,
    vaultId: vault.id,
  });
  expect(await bobDb.accountAvatarAttachment(bob.bundle.id, firstAvatarId)).toBeUndefined();

  const second = await aliceDb.updateAccountAvatar(alice.bundle.id, {
    encryptedAvatar: fakeEnvelope("second"),
    avatarId: secondAvatarId,
    vaultId: vault.id,
    keyVersion: 1,
    objectKey: `${alice.bundle.id}/avatar/${secondAvatarId}`,
    bytes: 512,
  });
  expect(second).toStrictEqual({
    updated: true,
    previousObjectKey: `${alice.bundle.id}/avatar/${firstAvatarId}`,
  });
  expect(await aliceDb.accountAvatarAttachment(alice.bundle.id, firstAvatarId)).toBeUndefined();
  expect(await aliceDb.accountAvatarAttachment(alice.bundle.id, secondAvatarId)).toStrictEqual({
    objectKey: `${alice.bundle.id}/avatar/${secondAvatarId}`,
    vaultId: vault.id,
  });

  const deleted = await aliceDb.deleteAccountAvatar(alice.bundle.id);
  expect(deleted).toStrictEqual({
    previousObjectKey: `${alice.bundle.id}/avatar/${secondAvatarId}`,
  });
  expect(await aliceDb.accountAvatarAttachment(alice.bundle.id, secondAvatarId)).toBeUndefined();
  expect((await aliceDb.account(alice.bundle.id))?.encryptedAvatar).toBeNull();
  expect(await aliceDb.deleteAccountAvatar(alice.bundle.id)).toStrictEqual({
    previousObjectKey: undefined,
  });

  // Stale keyVersion update is rejected without mutating account
  const stale = await aliceDb.updateAccountAvatar(alice.bundle.id, {
    encryptedAvatar: fakeEnvelope("stale"),
    avatarId: crypto.randomUUID(),
    vaultId: vault.id,
    keyVersion: 99,
    objectKey: `${alice.bundle.id}/avatar/stale`,
    bytes: 512,
  });
  expect(stale).toStrictEqual({ updated: false, previousObjectKey: undefined });

  // Revoked session is rejected on avatar delete
  await accounts.removeSession(alice.sessionHash);
  await expect(aliceDb.deleteAccountAvatar(alice.bundle.id)).rejects.toThrow("SESSION_EXPIRED");
});

it("allows owner, editor, and viewer to update own shared profile with CAS, generation fence, and membership isolation", async () => {
  const { owner, editor, viewer, outsider, workspace, viewerMembershipId } =
    await createSharedWorkspaceWithMembers();
  const ownerDb = new D1AccountRepository(d1, owner.sessionHash);
  const editorDb = new D1AccountRepository(d1, editor.sessionHash);
  const viewerDb = new D1AccountRepository(d1, viewer.sessionHash);
  const outsiderDb = new D1AccountRepository(d1, outsider.sessionHash);

  const ownerAvatarId = crypto.randomUUID();
  const viewerAvatarId = crypto.randomUUID();

  // Owner, editor, and viewer can all upsert their own profiles (including duplicate names via independent ciphertexts)
  const ownerSave = await ownerDb.upsertWorkspaceMemberProfile(owner.bundle.id, workspace.id, {
    keyVersion: 1,
    baseRevision: 0,
    revision: 1,
    ciphertext: fakeEnvelope("owner"),
    avatar: {
      id: ownerAvatarId,
      ownerId: owner.bundle.id,
      objectKey: `${owner.bundle.id}/profile-avatar/${workspace.id}/${owner.bundle.id}/${ownerAvatarId}`,
      bytes: 1024,
    },
    bytes: 256,
  });
  expect(ownerSave.ok).toBe(true);

  const editorSave = await editorDb.upsertWorkspaceMemberProfile(editor.bundle.id, workspace.id, {
    keyVersion: 1,
    baseRevision: 0,
    revision: 1,
    ciphertext: fakeEnvelope("editor"),
    avatar: null,
    bytes: 256,
  });
  expect(editorSave.ok).toBe(true);

  const viewerSave = await viewerDb.upsertWorkspaceMemberProfile(viewer.bundle.id, workspace.id, {
    keyVersion: 1,
    baseRevision: 0,
    revision: 1,
    ciphertext: fakeEnvelope("viewer"),
    avatar: {
      id: viewerAvatarId,
      ownerId: owner.bundle.id,
      objectKey: `${owner.bundle.id}/profile-avatar/${workspace.id}/${viewer.bundle.id}/${viewerAvatarId}`,
      bytes: 1024,
    },
    bytes: 256,
  });
  expect(viewerSave.ok).toBe(true);

  // Outsider is rejected from updating or reading avatars
  expect(
    await outsiderDb.upsertWorkspaceMemberProfile(outsider.bundle.id, workspace.id, {
      keyVersion: 1,
      baseRevision: 0,
      revision: 1,
      ciphertext: fakeEnvelope("outsider"),
      avatar: null,
      bytes: 256,
    }),
  ).toStrictEqual({ ok: false, reason: "forbidden" });
  expect(
    await outsiderDb.workspaceMemberAvatarAttachment(
      outsider.bundle.id,
      workspace.id,
      owner.bundle.id,
      ownerAvatarId,
    ),
  ).toBeUndefined();

  // CAS conflict rejects stale revision update
  expect(
    await viewerDb.upsertWorkspaceMemberProfile(viewer.bundle.id, workspace.id, {
      keyVersion: 1,
      baseRevision: 0,
      revision: 1,
      ciphertext: fakeEnvelope("stale"),
      avatar: null,
      bytes: 256,
    }),
  ).toStrictEqual({ ok: false, reason: "conflict", revision: 1, keyVersion: 1 });

  // Stale keyVersion rejected
  expect(
    await viewerDb.upsertWorkspaceMemberProfile(viewer.bundle.id, workspace.id, {
      keyVersion: 2,
      baseRevision: 1,
      revision: 2,
      ciphertext: fakeEnvelope("wronggen"),
      avatar: null,
      bytes: 256,
    }),
  ).toStrictEqual({ ok: false, reason: "key_mismatch" });

  // Members list returns current profiles; workspaces list returns ownerProfile
  const membersForViewer = await viewerDb.listWorkspaceMembers(viewer.bundle.id, workspace.id);
  expect(membersForViewer).toHaveLength(2);
  expect(membersForViewer.find((m) => m.userId === viewer.bundle.id)?.profile?.avatarId).toBe(
    viewerAvatarId,
  );
  const viewerWorkspaces = await viewerDb.listWorkspaces(viewer.bundle.id);
  expect(viewerWorkspaces.find((w) => w.id === workspace.id)?.ownerProfile?.avatarId).toBe(
    ownerAvatarId,
  );
  expect(
    await viewerDb.workspaceMemberAvatarAttachment(
      viewer.bundle.id,
      workspace.id,
      owner.bundle.id,
      ownerAvatarId,
    ),
  ).toBeDefined();

  // Updating with baseRevision > 0 when no profile exists fails cleanly
  const newJoiner = await register();
  const extraInviteId = crypto.randomUUID();
  await accounts.addInvitation({
    id: extraInviteId,
    workspaceId: workspace.id,
    tokenHash: "extra-token",
    encryptedKey: owner.bundle.vaults[0].master,
    expiresAt: Date.now() + 60_000,
    role: "viewer",
  });
  await accounts.joinWorkspace(
    newJoiner.bundle.id,
    extraInviteId,
    "extra-token",
    workspaceJoin(newJoiner.bundle, 1),
  );
  const newJoinerDb = new D1AccountRepository(d1, newJoiner.sessionHash);
  expect(
    await newJoinerDb.upsertWorkspaceMemberProfile(newJoiner.bundle.id, workspace.id, {
      keyVersion: 1,
      baseRevision: 1,
      revision: 2,
      ciphertext: fakeEnvelope("missing"),
      avatar: null,
      bytes: 128,
    }),
  ).toStrictEqual({ ok: false, reason: "forbidden" });

  // Departure removes profile and pauses profile updates while rotationPending is true
  const preLeaveKeys = await ownerDb.workspaceProfileAvatarKeys(workspace.id, viewer.bundle.id);
  expect(preLeaveKeys).toHaveLength(1);
  expect(await ownerDb.workspaceProfileAvatarKeys(workspace.id)).toHaveLength(2);
  const recentViewerDb = new D1AccountRepository(d1, viewer.sessionHash, 300_000);
  expect(
    await recentViewerDb.leaveWorkspace(viewer.bundle.id, workspace.id, viewerMembershipId),
  ).toBe(true);
  await ownerDb.removeOrphanedProfileAttachments(workspace.id, []);
  expect(await ownerDb.attachment(viewerAvatarId)).toBeDefined();
  await ownerDb.removeOrphanedProfileAttachments(workspace.id, [ownerAvatarId, viewerAvatarId]);
  expect(await ownerDb.attachment(ownerAvatarId)).toBeDefined();
  expect(await ownerDb.attachment(viewerAvatarId)).toBeUndefined();
  expect(
    (
      await d1
        .prepare("select user_id from attachment_attempts where object_key=? and created_at=0")
        .bind(preLeaveKeys[0].objectKey)
        .all()
    ).results,
  ).toStrictEqual([{ user_id: owner.bundle.id }]);
  expect(
    await editorDb.upsertWorkspaceMemberProfile(editor.bundle.id, workspace.id, {
      keyVersion: 1,
      baseRevision: 1,
      revision: 2,
      ciphertext: fakeEnvelope("paused"),
      avatar: null,
      bytes: 256,
    }),
  ).toStrictEqual({ ok: false, reason: "rotation_pending" });
  expect(
    await viewerDb.workspaceMemberAvatarAttachment(
      viewer.bundle.id,
      workspace.id,
      owner.bundle.id,
      ownerAvatarId,
    ),
  ).toBeUndefined();
});

it("removes revoked member profiles on stopSharing and hides stale keyVersion profiles", async () => {
  const { owner, editor, workspace } = await createSharedWorkspaceWithMembers();
  const ownerDb = new D1AccountRepository(d1, owner.sessionHash);
  const editorDb = new D1AccountRepository(d1, editor.sessionHash);
  await ownerDb.upsertWorkspaceMemberProfile(owner.bundle.id, workspace.id, {
    keyVersion: 1,
    baseRevision: 0,
    revision: 1,
    ciphertext: fakeEnvelope("owner1"),
    avatar: null,
    bytes: 128,
  });
  await editorDb.upsertWorkspaceMemberProfile(editor.bundle.id, workspace.id, {
    keyVersion: 1,
    baseRevision: 0,
    revision: 1,
    ciphertext: fakeEnvelope("editor1"),
    avatar: null,
    bytes: 128,
  });

  const stopped = await ownerDb.stopSharing(owner.bundle.id, workspace, 1);
  expect(stopped).toBe(true);

  // Old keyVersion=1 ownerProfile is no longer returned for keyVersion=2
  const workspaces = await ownerDb.listWorkspaces(owner.bundle.id);
  expect(workspaces.find((w) => w.id === workspace.id)?.ownerProfile).toBeUndefined();

  // Editor's profile row was deleted
  const rows = await d1
    .prepare(
      "select count(*) as count from workspace_member_profiles where workspace_id = ? and user_id = ?",
    )
    .bind(workspace.id, editor.bundle.id)
    .all<{ count: number }>();
  expect(rows.results[0]?.count).toBe(0);
});
