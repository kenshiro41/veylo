import { expect, it } from "vite-plus/test";
import { type Workspace } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import { requireValue } from "../../../tests/fixtures/required";
import {
  registerFixtureHooks,
  accounts,
  items,
  register,
  mutation,
  workspaceJoin,
} from "./db.fixture";
import { D1ItemRepository } from "./index";
registerFixtureHooks();
it("indexes body versions separately from workspace navigation and preserves legacy snapshots", async () => {
  const { bundle } = await register();
  const vault = bundle.vaults[0];
  const legacy = mutation(vault.id);
  const first = mutation(vault.id);
  first.item.navigation = vault.master;
  const body = mutation(vault.id, first.item.id, 1);
  body.item.navigation = vault.master;
  const renamed = mutation(vault.id, first.item.id, 2);
  renamed.item.navigation = vault.recovery;
  for (const entry of [legacy, first, body, renamed]) {
    expect(await items.push(bundle.id, entry)).toMatchObject({ ok: true });
  }
  const list = await items.pullStream(bundle.id, 0);
  expect(list.events.map(streamEventId)).toStrictEqual([
    legacy.item.id,
    first.item.id,
    first.item.id,
  ]);
  expect(list.events[0]).toMatchObject({ item: legacy.item });
  expect(list.events[1]).not.toHaveProperty("item");
  expect(await items.head(bundle.id, undefined, "navigation")).toBe(list.cursor);
  const history = await items.pullStream(bundle.id, 1, undefined, first.item.id);
  expect(history.events.map(({ version }) => version)).toStrictEqual([2, 3]);
  expect(await items.head(bundle.id, undefined, { pageId: first.item.id })).toBe(3);
  await expect(items.pullStream(bundle.id, 99, undefined, first.item.id)).rejects.toThrow(
    "SYNC_ROLLBACK",
  );
  await expect(items.pullStream(bundle.id, list.cursor - 1)).rejects.toThrow("SYNC_ROLLBACK");
});
it("lists and idempotently cancels pending invitations in an owned workspace", async () => {
  const { bundle: owner } = await register();
  const { bundle: outsider } = await register();
  const id = crypto.randomUUID();
  const metadata = owner.vaults[0].master;
  const access = { vaultId: owner.vaults[0].id, keyVersion: 1, wrappedKey: metadata };
  await accounts.createWorkspace(owner.id, { id, ownerId: owner.id, metadata, access });
  const inviteId = crypto.randomUUID();
  const expiresAt = Date.now() + 60000;
  await accounts.addInvitation({
    id: inviteId,
    workspaceId: id,
    tokenHash: "invite",
    encryptedKey: metadata,
    expiresAt,
    role: "editor",
  });
  expect(await accounts.listWorkspaceInvitations(outsider.id, id)).toStrictEqual([]);
  await accounts.cancelWorkspaceInvitation(outsider.id, id, inviteId);
  expect(await accounts.listWorkspaceInvitations(owner.id, id)).toStrictEqual([
    { id: inviteId, role: "editor", expiresAt },
  ]);
  await accounts.cancelWorkspaceInvitation(owner.id, id, inviteId);
  await accounts.cancelWorkspaceInvitation(owner.id, id, inviteId);
  expect(await accounts.listWorkspaceInvitations(owner.id, id)).toStrictEqual([]);
});
it("assigns the invitation role at join and gates storage writes on the current role", async () => {
  const owner = (await register()).bundle;
  const member = (await register()).bundle;
  const metadata = owner.vaults[0].master;
  const access = { vaultId: owner.vaults[0].id, keyVersion: 1, wrappedKey: metadata };
  const id = crypto.randomUUID();
  await accounts.createWorkspace(owner.id, { id, ownerId: owner.id, metadata, access });
  const invite = {
    id: crypto.randomUUID(),
    workspaceId: id,
    tokenHash: "hash",
    encryptedKey: metadata,
    expiresAt: Date.now() + 60000,
    role: "viewer" as const,
  };
  await accounts.addInvitation(invite);
  expect(
    await accounts.joinWorkspace(member.id, invite.id, invite.tokenHash, workspaceJoin(member)),
  ).toBe(true);
  const row = requireValue((await accounts.listWorkspaceMembers(owner.id, id))[0]);
  expect(row).toMatchObject({ userId: member.id, role: "viewer" });
  expect(await accounts.listWorkspaceMembers(member.id, id)).toStrictEqual([row]);
  expect(await accounts.changeWorkspaceRole(member.id, id, row.id, "editor")).toBe(false);
  const page = mutation(id);
  await expect(items.push(owner.id, page, member.id)).rejects.toThrow("WORKSPACE_READ_ONLY");
  const asset = {
    id: crypto.randomUUID(),
    objectKey: "object",
    vaultId: id,
    userId: owner.id,
    createdAt: Date.now(),
  };
  expect((await accounts.addAttachment(asset, 1, member.id)).meta.changes).toBe(0);
  expect(await accounts.changeWorkspaceRole(owner.id, id, row.id, "editor")).toBe(true);
  expect(await items.push(owner.id, page, member.id)).toMatchObject({ ok: true });
  expect((await accounts.addAttachment(asset, 1, member.id)).meta.changes).toBe(1);
  expect(await accounts.attachmentForUpload(member.id, asset.id)).toStrictEqual(asset);
  expect(await accounts.readableAttachment(member.id, asset.id)).toStrictEqual({
    objectKey: asset.objectKey,
  });
  const fileScope = "file:vault:" + id;
  await d1
    .prepare("update write_budgets set used = capacity where scope = ?")
    .bind(fileScope)
    .run();
  await expect(accounts.checkAttachmentBudget(owner.id, id, 9000)).rejects.toThrow(
    "WRITE_BUDGET_EXCEEDED",
  );
  const another = { ...asset, id: crypto.randomUUID(), objectKey: "another" };
  await expect(accounts.addAttachment(another, 1, owner.id, 9000)).rejects.toThrow(
    "WRITE_BUDGET_EXCEEDED",
  );
  expect(await accounts.attachment(another.id)).toBeUndefined();
  expect((await accounts.addAttachment(asset, 1, member.id)).meta.changes).toBe(0);
  expect(
    (
      await d1
        .prepare("select scope, used from write_budgets where scope in (?,?)")
        .bind("file:actor:" + owner.id, "file:actor:" + member.id)
        .all()
    ).results,
  ).toStrictEqual([{ scope: "file:actor:" + member.id, used: 8192 }]);
  const pending = { ...invite, id: crypto.randomUUID(), tokenHash: "pending" };
  await accounts.addInvitation(pending);
  expect(await accounts.leaveWorkspace(owner.id, id, row.id)).toBe(false);
  expect(await accounts.listWorkspaceInvitations(owner.id, id)).toHaveLength(1);
  expect(await accounts.leaveWorkspace(member.id, id, row.id)).toBe(true);
  expect(await accounts.readableAttachment(member.id, asset.id)).toBeUndefined();
  expect(await accounts.listWorkspaceInvitations(owner.id, id)).toStrictEqual([]);
  expect(await accounts.leaveWorkspace(member.id, id, row.id)).toBe(false);
  const remaining = (await accounts.listWorkspaces(owner.id)).find((entry) => entry.id === id);
  expect(remaining).toMatchObject({ rotationPending: true, keyVersion: 1 });
  expect(await accounts.listWorkspaceMembers(member.id, id)).toStrictEqual([]);
  await expect(items.push(owner.id, mutation(id))).rejects.toThrow("WORKSPACE_READ_ONLY");
});
it("isolates workspaces, grants membership once, and keeps account key rotation independent", async () => {
  const owner = await register();
  const member = await register();
  const outsider = await register();
  const access = {
    vaultId: owner.bundle.vaults[0].id,
    keyVersion: 1,
    wrappedKey: owner.bundle.vaults[0].master,
  };
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    ownerId: owner.bundle.id,
    metadata: access.wrappedKey,
    access,
  };
  const other = { ...workspace, id: crypto.randomUUID() };
  await accounts.createWorkspace(owner.bundle.id, workspace);
  await accounts.createWorkspace(owner.bundle.id, other);
  expect(await accounts.listWorkspaces(owner.bundle.id)).toHaveLength(3);
  expect(await accounts.vault(member.bundle.id, workspace.id)).toBeUndefined();
  const invite = {
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    tokenHash: "hashed-token",
    encryptedKey: access.wrappedKey,
    expiresAt: Date.now() + 60000,
  };
  await accounts.addInvitation(invite);
  expect(await accounts.invitation(invite.id, "wrong-token")).toBeUndefined();
  expect(await accounts.invitation(invite.id, invite.tokenHash)).toMatchObject({
    id: workspace.id,
  });
  const join = workspaceJoin(member.bundle);
  const outsiderJoin = workspaceJoin(outsider.bundle);
  expect(await accounts.joinWorkspace(member.bundle.id, invite.id, invite.tokenHash, join)).toBe(
    true,
  );
  expect(
    await accounts.joinWorkspace(outsider.bundle.id, invite.id, invite.tokenHash, outsiderJoin),
  ).toBe(false);
  expect(await accounts.invitation(invite.id, invite.tokenHash)).toBeUndefined();
  const joined = (await accounts.listWorkspaces(member.bundle.id)).find(
    ({ id }) => id === workspace.id,
  );
  expect(joined).toMatchObject({
    ...workspace,
    ...join,
    role: "editor",
  });
  expect(await accounts.vault(member.bundle.id, workspace.id)).toMatchObject({
    userId: owner.bundle.id,
    kind: "workspace",
  });
  expect(await accounts.vault(member.bundle.id, other.id)).toBeUndefined();
  expect(await accounts.approvedWorkspaceSessions(workspace.id)).toStrictEqual(
    expect.arrayContaining([{ id: owner.sessionHash }, { id: member.sessionHash }]) as unknown,
  );
  const stale = new D1ItemRepository(d1, member.sessionHash, crypto.randomUUID());
  const current = new D1ItemRepository(d1, member.sessionHash, join.membershipId);
  const personal = mutation(owner.bundle.vaults[0].id);
  const shared = mutation(workspace.id);
  await items.push(owner.bundle.id, personal);
  const save = (change: typeof shared) => stale.push(owner.bundle.id, change, member.bundle.id);
  await expect(save(shared)).rejects.toThrow("ITEM_NOT_FOUND");
  await expect(current.push(owner.bundle.id, shared, member.bundle.id)).resolves.toMatchObject({
    ok: true,
  });
  await expect(save(shared)).rejects.toThrow("ITEM_NOT_FOUND");
  await expect(save(mutation(workspace.id, shared.item.id, 0))).rejects.toThrow("ITEM_NOT_FOUND");
  await expect(stale.pullStream(member.bundle.id, 0, workspace.id, shared.item.id)).rejects.toThrow(
    "ITEM_NOT_FOUND",
  );
  await expect(
    items.push(owner.bundle.id, { ...shared, item: { ...shared.item, vaultId: other.id } }),
  ).rejects.toThrow("ITEM_NOT_FOUND");
  await items.push(owner.bundle.id, mutation(other.id));
  expect((await items.pull(owner.bundle.id, 0)).events.map((e) => e.item.id)).toStrictEqual([
    personal.item.id,
  ]);
  expect(
    (await items.pull(owner.bundle.id, 0, workspace.id)).events.map((e) => e.item.id),
  ).toStrictEqual([shared.item.id]);
  await expect(
    items.push(owner.bundle.id, mutation(workspace.id, personal.item.id)),
  ).rejects.toThrow("ITEM_NOT_FOUND");
  await accounts.updateKeys(owner.bundle.id, owner.bundle, 1);
  expect(await accounts.vault(member.bundle.id, workspace.id)).toMatchObject({ keyVersion: 1 });
  const expiredId = crypto.randomUUID();
  await accounts.addInvitation({ ...invite, id: expiredId, expiresAt: Date.now() - 1 });
  expect(await accounts.invitation(expiredId, invite.tokenHash)).toBeUndefined();
  expect(
    await accounts.joinWorkspace(outsider.bundle.id, expiredId, invite.tokenHash, outsiderJoin),
  ).toBe(false);
});
it("checks session ownership and live access when authorizing a page room", async () => {
  const owner = await register();
  const outsider = await register();
  const vault = owner.bundle.vaults[0];
  const workspace = {
    id: crypto.randomUUID(),
    ownerId: owner.bundle.id,
    metadata: null,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  };
  await accounts.createWorkspace(owner.bundle.id, workspace);
  expect(await accounts.approvedRoomSession(owner.sessionHash, owner.bundle.id)).toBe(true);
  expect(await accounts.approvedRoomSession(owner.sessionHash, owner.bundle.id, workspace.id)).toBe(
    true,
  );
  expect(
    await accounts.approvedRoomSession(outsider.sessionHash, outsider.bundle.id, workspace.id),
  ).toBe(false);
  expect(
    await accounts.approvedRoomSession(owner.sessionHash, outsider.bundle.id, workspace.id),
  ).toBe(false);
  const ownerScope = { userId: owner.bundle.id, workspaceId: workspace.id };
  const ids = [owner.sessionHash, outsider.sessionHash];
  const fullRoom = [
    ...Array.from({ length: 32_766 }, (_, index) => index.toString(16).padStart(64, "0")),
    ...ids,
  ];
  expect(
    await accounts.roomMutationVault(owner.sessionHash, owner.bundle.id, workspace.id),
  ).toMatchObject({
    approved: 1,
    vault: { id: workspace.id },
  });
  expect(
    await accounts.roomMutationVault(outsider.sessionHash, outsider.bundle.id, workspace.id),
  ).toStrictEqual({
    approved: 1,
    vault: null,
  });
  const membershipId = requireValue(
    await accounts.approvedRoomMembership(owner.sessionHash, owner.bundle.id, workspace.id),
  );
  const ownerRecipient = { id: owner.sessionHash, membershipId };
  expect(await accounts.approvedRoomRecipients(ownerScope, ids)).toStrictEqual([ownerRecipient]);
  expect(
    await accounts.approvedRoomRecipients(ownerScope, fullRoom, owner.sessionHash),
  ).toStrictEqual([{ id: null, membershipId: null }, ownerRecipient]);
  await d1.prepare("update vaults set deleted=1 where id=?").bind(workspace.id).run();
  expect(await accounts.approvedRoomRecipients(ownerScope, ids)).toStrictEqual([]);
  await d1.prepare("update vaults set deleted=0 where id=?").bind(workspace.id).run();
  const personalScope = { userId: outsider.bundle.id };
  const personalRecipient = { id: outsider.sessionHash };
  expect(await accounts.approvedRoomRecipients(personalScope, ids)).toStrictEqual([
    personalRecipient,
  ]);
  // HTTP notifications require an authorized source even when a valid recipient is connected.
  expect(
    await accounts.approvedRoomRecipients(personalScope, ids, outsider.sessionHash),
  ).toStrictEqual([{ id: null }, personalRecipient]);
  expect(
    await accounts.approvedRoomRecipients(personalScope, ids, owner.sessionHash),
  ).toStrictEqual([personalRecipient]);
  await d1
    .prepare("UPDATE sessions SET expires_at = ? WHERE id = ?")
    .bind(Date.now() - 1, outsider.sessionHash)
    .run();
  expect(
    await accounts.roomMutationVault(
      outsider.sessionHash,
      outsider.bundle.id,
      outsider.bundle.vaults[0].id,
    ),
  ).toMatchObject({ approved: 0 });
  expect(await accounts.approvedRoomRecipients(personalScope, ids)).toStrictEqual([]);
  await accounts.removeSession(owner.sessionHash);
  expect(await accounts.approvedRoomSession(owner.sessionHash, owner.bundle.id, workspace.id)).toBe(
    false,
  );
  expect(
    await accounts.roomMutationVault(owner.sessionHash, owner.bundle.id, workspace.id),
  ).toMatchObject({
    approved: 0,
  });
  expect(await accounts.approvedRoomRecipients(ownerScope, ids, owner.sessionHash)).toStrictEqual(
    [],
  );
});
it("checks cursor gaps and rollback within the requested workspace", async () => {
  const { bundle } = await register();
  const vault = bundle.vaults[0];
  const workspaceId = crypto.randomUUID();
  await accounts.createWorkspace(bundle.id, {
    id: workspaceId,
    ownerId: bundle.id,
    metadata: null,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  });
  const shared = mutation(workspaceId);
  await items.push(bundle.id, shared);
  await items.push(bundle.id, mutation(vault.id));
  const { cursor } = await items.pull(bundle.id, 0);
  await expect(items.pull(bundle.id, cursor, workspaceId)).rejects.toThrow("SYNC_ROLLBACK");
  const update = mutation(workspaceId, shared.item.id, 1);
  await items.push(bundle.id, update);
  const page = await items.pull(bundle.id, cursor, workspaceId);
  expect(page.events.map((event) => event.mutationId)).toStrictEqual([update.id]);
  expect(await items.pull(bundle.id, page.cursor, workspaceId)).toStrictEqual({
    events: [],
    cursor: page.cursor,
    more: false,
  });
});
it("atomically stops sharing, rejects stale rotations and invitations, and fences old writes", async () => {
  const owner = await register();
  const member = await register();
  const other = await register();
  const vault = owner.bundle.vaults[0];
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    ownerId: owner.bundle.id,
    metadata: vault.master,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  };
  await accounts.createWorkspace(owner.bundle.id, workspace);
  const invitation = {
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    tokenHash: "token",
    encryptedKey: vault.master,
    expiresAt: Date.now() + 60000,
  };
  await accounts.addInvitation(invitation);
  await accounts.joinWorkspace(
    member.bundle.id,
    invitation.id,
    invitation.tokenHash,
    workspaceJoin(member.bundle),
  );
  const pending = { ...invitation, id: crypto.randomUUID() };
  await accounts.addInvitation(pending);
  const change = mutation(workspace.id);
  await items.push(owner.bundle.id, change, member.bundle.id);
  const next = {
    ...workspace,
    keyVersion: 2,
    metadata: vault.recovery,
    access: { ...requireValue(workspace.access), wrappedKey: vault.recovery },
  };
  await assertSharingRollback({ member, next, owner, workspace, pending });
  const results = await Promise.all([
    accounts.stopSharing(owner.bundle.id, next, 1),
    accounts.stopSharing(owner.bundle.id, { ...next, access: workspace.access }, 1),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const current = requireValue(
    (await accounts.listWorkspaces(owner.bundle.id)).find((w) => w.id === workspace.id),
  );
  expect(current.keyVersion).toBe(2);
  expect(
    await accounts.renameWorkspace(owner.bundle.id, workspace.id, {
      metadata: vault.master,
      keyVersion: 1,
    }),
  ).toBe(false);
  expect(
    (await accounts.listWorkspaces(owner.bundle.id)).find((w) => w.id === workspace.id)?.metadata,
  ).toStrictEqual(current.metadata);
  expect(await accounts.vault(member.bundle.id, workspace.id)).toBeUndefined();
  expect(await accounts.approvedWorkspaceSessions(workspace.id)).toStrictEqual([
    { id: owner.sessionHash },
  ]);
  expect(await accounts.invitation(pending.id, pending.tokenHash)).toBeUndefined();
  expect(
    await accounts.joinWorkspace(
      other.bundle.id,
      pending.id,
      pending.tokenHash,
      workspaceJoin(other.bundle),
    ),
  ).toBe(false);
  expect(
    (await accounts.addInvitation({ ...pending, id: crypto.randomUUID() }, 1)).meta.changes,
  ).toBe(0);
  await assertRotatedWorkspaceWrites({
    workspace,
    change,
    owner,
    member,
    next,
    vault,
    current,
    pending,
  });
});
it("renames personal and shared workspaces only for their owner", async () => {
  const owner = await register();
  const member = await register();
  const vault = owner.bundle.vaults[0];
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    ownerId: owner.bundle.id,
    metadata: null,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  };
  await accounts.createWorkspace(owner.bundle.id, workspace);
  await accounts.renameWorkspace(owner.bundle.id, vault.id, {
    metadata: vault.master,
    keyVersion: 1,
  });
  await accounts.renameWorkspace(owner.bundle.id, workspace.id, {
    metadata: vault.master,
    keyVersion: 1,
  });
  expect((await accounts.listWorkspaces(owner.bundle.id)).map((w) => w.metadata)).toStrictEqual([
    vault.master,
    vault.master,
  ]);
  await accounts.renameWorkspace(member.bundle.id, workspace.id, {
    metadata: vault.recovery,
    keyVersion: 1,
  });
  expect(
    (await accounts.listWorkspaces(owner.bundle.id)).find((w) => w.id === workspace.id)?.metadata,
  ).toStrictEqual(vault.master);
});
it("consumes a workspace invitation atomically when two accounts join concurrently", async () => {
  const owner = await register();
  const a = await register();
  const b = await register();
  const vault = owner.bundle.vaults[0];
  const access = { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master };
  const workspace = { id: crypto.randomUUID(), ownerId: owner.bundle.id, metadata: null, access };
  await accounts.createWorkspace(owner.bundle.id, workspace);
  const id = crypto.randomUUID();
  await accounts.addInvitation({
    id,
    workspaceId: workspace.id,
    tokenHash: "hash",
    encryptedKey: vault.master,
    expiresAt: Date.now() + 60000,
  });
  const result = await Promise.all([
    accounts.joinWorkspace(a.bundle.id, id, "hash", workspaceJoin(a.bundle)),
    accounts.joinWorkspace(b.bundle.id, id, "hash", workspaceJoin(b.bundle)),
  ]);
  expect(result.filter(Boolean)).toHaveLength(1);
  expect(await accounts.invitation(id, "hash")).toBeUndefined();
  expect(await accounts.listWorkspaceMembers(owner.bundle.id, workspace.id)).toHaveLength(1);
});
it("keeps an invitation available when a join inserts no member row", async () => {
  const { bundle: owner } = await register();
  const { bundle: member } = await register();
  const { bundle: recipient } = await register();
  const workspaceId = crypto.randomUUID();
  const vault = owner.vaults[0];
  const access = { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master };
  await accounts.createWorkspace(owner.id, {
    id: workspaceId,
    ownerId: owner.id,
    metadata: null,
    access,
  });
  const invitation = {
    id: crypto.randomUUID(),
    workspaceId,
    tokenHash: "hash",
    encryptedKey: vault.master,
    expiresAt: Date.now() + 60_000,
  };
  const pending = { ...invitation, id: crypto.randomUUID() };
  await accounts.addInvitation(invitation);
  await accounts.addInvitation(pending);
  const memberId = crypto.randomUUID();
  const join = (account: typeof owner, id: string, token: string, membershipId: string) =>
    accounts.joinWorkspace(account.id, id, token, workspaceJoin(account, 1, membershipId));
  expect(await join(member, invitation.id, invitation.tokenHash, memberId)).toBe(true);

  expect(await join(recipient, pending.id, "wrong-hash", memberId)).toBe(false);
  expect(await join(recipient, pending.id, pending.tokenHash, memberId)).toBe(false);
  expect(await join(member, pending.id, pending.tokenHash, crypto.randomUUID())).toBe(false);

  const recipientId = crypto.randomUUID();
  expect(await join(recipient, pending.id, pending.tokenHash, recipientId)).toBe(true);
  expect(await accounts.invitation(pending.id, pending.tokenHash)).toBeUndefined();
  expect(await accounts.listWorkspaceMembers(owner.id, workspaceId)).toStrictEqual(
    expect.arrayContaining([
      expect.objectContaining({ userId: member.id, id: memberId }),
      expect.objectContaining({ userId: recipient.id, id: recipientId }),
    ]),
  );
});
it("preserves saved wraps and invitations when a personal generation advances before publication", async () => {
  const { bundle } = await register();
  const { bundle: member } = await register();
  const vault = bundle.vaults[0];
  const access = { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master };
  const workspace = { id: crypto.randomUUID(), ownerId: bundle.id, metadata: vault.master, access };
  expect(await accounts.createWorkspace(bundle.id, workspace)).toBe(true);
  expect(await accounts.createWorkspace(bundle.id, workspace)).toBe(false);
  const invite = {
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    tokenHash: "hash",
    encryptedKey: vault.master,
    expiresAt: Date.now() + 60_000,
  };
  await accounts.addInvitation(invite);
  const pending = { ...invite, id: crypto.randomUUID() };
  await accounts.addInvitation(pending);
  for (const account of [bundle, member]) {
    const [current, ...otherVaults] = account.vaults;
    const next = { ...current, keyVersion: 2, previous: [current] };
    expect(
      await accounts.updateKeys(account.id, { ...account, vaults: [next, ...otherVaults] }, 1),
    ).toBeDefined();
  }
  const newWorkspace = { ...workspace, id: crypto.randomUUID() };
  const stale = workspaceJoin(member);
  const join = { ...stale, access: { ...stale.access, keyVersion: 2 } };
  expect(
    await accounts.renameWorkspace(bundle.id, vault.id, { metadata: vault.master, keyVersion: 1 }),
  ).toBe(false);
  expect(
    await accounts.renameWorkspace(bundle.id, vault.id, {
      metadata: vault.recovery,
      keyVersion: 2,
    }),
  ).toBe(true);
  expect(await accounts.createWorkspace(bundle.id, newWorkspace)).toBe(false);
  expect(await accounts.vault(bundle.id, newWorkspace.id)).toBeUndefined();
  expect(await accounts.stopSharing(bundle.id, workspace, 1)).toBe(false);
  expect(await accounts.joinWorkspace(member.id, invite.id, invite.tokenHash, stale)).toBe(false);
  expect(
    await accounts.joinWorkspace(member.id, invite.id, invite.tokenHash, {
      ...join,
      keyVersion: 2,
    }),
  ).toBe(false);
  expect(await accounts.invitation(invite.id, invite.tokenHash)).toBeDefined();
  expect(await accounts.listWorkspaces(bundle.id)).toContainEqual({
    ...workspace,
    keyVersion: 1,
    role: "editor",
  });
  expect(await accounts.joinWorkspace(member.id, invite.id, invite.tokenHash, join)).toBe(true);
  expect(await accounts.listWorkspaces(member.id)).toContainEqual({
    ...workspace,
    ...join,
    role: "editor",
    joinedKeyVersion: 1,
  });
  expect(
    await accounts.stopSharing(
      bundle.id,
      { ...workspace, access: { ...access, keyVersion: 2 } },
      1,
    ),
  ).toBe(true);
  expect(await accounts.vault(member.id, workspace.id)).toBeUndefined();
  expect(await accounts.invitation(pending.id, pending.tokenHash)).toBeUndefined();
});
async function assertSharingRollback({
  member,
  next,
  owner,
  workspace,
  pending,
}: {
  member: Awaited<ReturnType<typeof register>>;
  next: Workspace;
  owner: Awaited<ReturnType<typeof register>>;
  workspace: Workspace;
  pending: Parameters<typeof accounts.addInvitation>[0];
}) {
  expect(await accounts.stopSharing(member.bundle.id, next, 1)).toBe(false);
  await d1
    .prepare(
      "CREATE TRIGGER test_stop_sharing_failure BEFORE DELETE ON workspace_invitations BEGIN SELECT RAISE(ABORT, 'test interruption'); END",
    )
    .run();
  try {
    await expect(accounts.stopSharing(owner.bundle.id, next, 1)).rejects.toThrow(
      "test interruption",
    );
  } finally {
    await d1.prepare("DROP TRIGGER test_stop_sharing_failure").run();
  }
  expect(await accounts.vault(member.bundle.id, workspace.id)).toMatchObject({ keyVersion: 1 });
  expect(
    (await accounts.listWorkspaces(owner.bundle.id)).find((w) => w.id === workspace.id),
  ).toMatchObject({ metadata: workspace.metadata, access: workspace.access });
  expect(await accounts.invitation(pending.id, pending.tokenHash)).toBeDefined();
}
async function assertRotatedWorkspaceWrites({
  workspace,
  change,
  owner,
  member,
  next,
  vault,
  current,
  pending,
}: {
  workspace: Workspace;
  change: ReturnType<typeof mutation>;
  owner: Awaited<ReturnType<typeof register>>;
  member: Awaited<ReturnType<typeof register>>;
  next: Workspace;
  vault: Awaited<ReturnType<typeof register>>["bundle"]["vaults"][number];
  current: Workspace;
  pending: Parameters<typeof accounts.addInvitation>[0];
}) {
  const stale = mutation(workspace.id, change.item.id, 1);
  await expect(items.push(owner.bundle.id, stale)).rejects.toThrow("KEY_REFRESH_REQUIRED");
  await expect(items.push(owner.bundle.id, mutation(workspace.id))).rejects.toThrow(
    "KEY_REFRESH_REQUIRED",
  );
  const fresh = mutation(workspace.id, change.item.id, 1);
  fresh.item.keyVersion = 2;
  await expect(items.push(owner.bundle.id, fresh, member.bundle.id)).rejects.toThrow(
    "ITEM_NOT_FOUND",
  );
  expect(await items.push(owner.bundle.id, fresh)).toMatchObject({
    ok: true,
    event: { version: 2 },
  });
  const file = {
    id: crypto.randomUUID(),
    userId: owner.bundle.id,
    vaultId: workspace.id,
    objectKey: "test/2",
    createdAt: Date.now(),
  };
  expect((await accounts.addAttachment(file, 1)).meta.changes).toBe(0);
  expect((await accounts.addAttachment(file, 2, member.bundle.id)).meta.changes).toBe(0);
  expect((await accounts.addAttachment(file, 2)).meta.changes).toBe(1);
  expect(await accounts.stopSharing(owner.bundle.id, { ...next, metadata: vault.master }, 1)).toBe(
    false,
  );
  expect(
    (await accounts.listWorkspaces(owner.bundle.id)).find((w) => w.id === workspace.id),
  ).toStrictEqual(current);
  const renewed = { ...pending, id: crypto.randomUUID() };
  await accounts.addInvitation(renewed, 2);
  expect(await accounts.stopSharing(owner.bundle.id, current, 1)).toBe(false);
  expect(await accounts.invitation(renewed.id, renewed.tokenHash)).toBeDefined();
}
it("admits one last concurrent save, preserves replay and isolates other actors until reset", async () => {
  const { bundle } = await register();
  const vault = bundle.vaults[0].id;
  const scope = "event:actor:" + bundle.id;
  await d1
    .prepare("insert into write_budgets values (?, unixepoch()/3600, 67108864 - 8192, 67108864)")
    .bind(scope)
    .run();
  const pages = [mutation(vault), mutation(vault)];
  const outcomes = await Promise.allSettled(pages.map((page) => items.push(bundle.id, page)));
  const winner = outcomes.findIndex((result) => result.status === "fulfilled");
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(outcomes[1 - winner]).toMatchObject({
    status: "rejected",
    reason: new Error("WRITE_BUDGET_EXCEEDED"),
  });
  expect(await items.push(bundle.id, pages[winner])).toMatchObject({ ok: true });
  expect((await items.pullStream(bundle.id, 0)).events).toHaveLength(1);
  expect(
    (
      await d1
        .prepare("select used from write_budgets where scope = ?")
        .bind("event:vault:" + vault)
        .all()
    ).results,
  ).toStrictEqual([{ used: 8192 }]);
  const other = await register();
  expect(await items.push(other.bundle.id, mutation(other.bundle.vaults[0].id))).toMatchObject({
    ok: true,
  });
  await d1.prepare("update write_budgets set window = 0 where scope = ?").bind(scope).run();
  expect(await items.push(bundle.id, pages[1 - winner])).toMatchObject({ ok: true });
});
it("charges the full encrypted payload and propagates unrelated batch failures without saving", async () => {
  const { bundle } = await register();
  const page = mutation(bundle.vaults[0].id);
  page.item.content.data = "A".repeat(10000);
  const scope = "event:actor:" + bundle.id;
  await d1
    .prepare(
      "CREATE TRIGGER budget_fault BEFORE INSERT ON write_budgets BEGIN SELECT RAISE(ABORT, 'budget storage unavailable'); END",
    )
    .run();
  try {
    await expect(items.push(bundle.id, page)).rejects.toThrow("budget storage unavailable");
    expect((await items.pullStream(bundle.id, 0)).events).toHaveLength(0);
  } finally {
    await d1.prepare("DROP TRIGGER budget_fault").run();
  }
  await items.push(bundle.id, page);
  expect(
    (await d1.prepare("select used from write_budgets where scope = ?").bind(scope).all()).results,
  ).toStrictEqual([{ used: JSON.stringify(page.item).length }]);
});

function streamEventId(event: { page: { id: string } } | { item: { id: string } }) {
  return "page" in event ? event.page.id : event.item.id;
}
