import { and } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { MAX_LEGACY_KEYS, type KeyHistorySegment } from "@veylo/shared/key-history";
import { d1 } from "../../../tests/fixtures/d1";
import { accounts, register, registerFixtureHooks, workspaceJoin } from "./db.fixture";
import { database, eq, schema, D1AccountRepository } from "./index";

registerFixtureHooks();

function segment(
  vaultId: string,
  baseVersion: number,
  previous: KeyHistorySegment["previous"] = null,
  marker = "A",
): KeyHistorySegment {
  const keyVersions = previous
    ? [baseVersion]
    : Array.from({ length: baseVersion }, (_, index) => index + 1);
  return {
    v: 1,
    kind: "workspace",
    vaultId,
    head: { keyVersion: baseVersion + 1, digest: marker.repeat(43) },
    previous,
    keyVersions,
    envelope: {
      v: 1,
      iv: marker.repeat(16),
      data: marker.repeat(Math.ceil(((keyVersions.length * 32 + 16) * 4) / 3)),
    },
  };
}

async function fixture(keyVersion: number) {
  // Fixture setup only needs two existing accounts. Keep concurrent D1 calls in the CAS test.
  const registeredOwner = await register();
  const registeredMember = await register();
  const { bundle: owner } = registeredOwner;
  const { bundle: member } = registeredMember;
  const [vault] = owner.vaults;
  const ownerDb = new D1AccountRepository(d1, registeredOwner.sessionHash, 60_000);
  const memberDb = new D1AccountRepository(d1, registeredMember.sessionHash);
  const id = crypto.randomUUID();
  const access = { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master };
  const workspace = { id, ownerId: owner.id, metadata: vault.master, access };
  expect(await ownerDb.createWorkspace(owner.id, workspace)).toBe(true);
  const db = database(d1);
  await db.update(schema.vaults).set({ keyVersion }).where(eq(schema.vaults.id, id));
  const invite = {
    id: crypto.randomUUID(),
    workspaceId: id,
    tokenHash: crypto.randomUUID(),
    encryptedKey: vault.master,
    expiresAt: Date.now() + 60_000,
  };
  return {
    db,
    ownerDb,
    memberDb,
    workspace,
    invite,
    ownerId: owner.id,
    memberId: member.id,
    deviceId: registeredMember.deviceId,
    nextMetadata: vault.recovery,
    join: workspaceJoin(member, keyVersion),
  };
}

it("rejects missing or mismatched membership IDs without consuming the invitation", async () => {
  const { ownerDb, memberDb, invite, ownerId, memberId, join } = await fixture(1);
  const { id, tokenHash } = invite;
  expect((await ownerDb.addInvitation(invite, 1, ownerId)).meta.changes).toBe(1);

  const { membershipId, ...legacyAccess } = join.access;
  for (const access of [legacyAccess, join.access]) {
    const missingId = { access, keyVersion: 1 };
    // @ts-expect-error Older callers can still omit the required ID at runtime.
    expect(await memberDb.joinWorkspace(memberId, id, tokenHash, missingId)).toBe(false);
  }
  expect(
    await memberDb.joinWorkspace(memberId, id, tokenHash, {
      membershipId,
      access: legacyAccess,
      keyVersion: 1,
    }),
  ).toBe(false);
  expect(
    await memberDb.joinWorkspace(memberId, id, tokenHash, {
      ...join,
      membershipId: crypto.randomUUID(),
    }),
  ).toBe(false);
  expect(await memberDb.vault(memberId, invite.workspaceId)).toBeUndefined();
  expect(await memberDb.invitation(id, tokenHash, memberId)).toBeDefined();
  expect(await memberDb.joinWorkspace(memberId, id, tokenHash, join)).toBe(true);
});

it("migrates the maximum legacy generation in one batch and leaves no partial state on conflicts", async () => {
  const base = MAX_LEGACY_KEYS;
  const { db, ownerDb, memberDb, workspace, invite, ownerId, memberId, join, nextMetadata } =
    await fixture(base);
  const { id } = workspace;
  const pending = { ...invite, id: crypto.randomUUID() };
  expect((await ownerDb.addInvitation(invite, base, ownerId)).meta.changes).toBe(1);
  expect(await memberDb.joinWorkspace(memberId, invite.id, invite.tokenHash, join)).toBe(true);
  expect((await ownerDb.addInvitation(pending, base, ownerId)).meta.changes).toBe(1);

  const history = segment(id, base);
  const rotation = {
    ...workspace,
    metadata: nextMetadata,
    access: { ...workspace.access, wrappedKey: nextMetadata },
  };
  for (const invalidBase of [0, Number.MAX_SAFE_INTEGER]) {
    expect(await ownerDb.stopSharing(ownerId, rotation, invalidBase)).toBe(false);
  }
  expect(await ownerDb.stopSharing(ownerId, rotation, base)).toBe(false);
  expect(
    await ownerDb.stopSharing(
      ownerId,
      { ...rotation, history: { ...history, keyVersions: history.keyVersions.slice(1) } },
      base,
    ),
  ).toBe(false);
  expect(
    await ownerDb.stopSharing(
      ownerId,
      {
        ...rotation,
        history: { ...history, vaultId: crypto.randomUUID() },
      },
      base,
    ),
  ).toBe(false);

  const slot = and(
    eq(schema.keyHistorySegments.vaultId, id),
    eq(schema.keyHistorySegments.keyVersion, base + 1),
  );
  await db
    .insert(schema.keyHistorySegments)
    .values({ vaultId: id, keyVersion: base + 1, segment: history });
  await expect(ownerDb.stopSharing(ownerId, { ...rotation, history }, base)).rejects.toThrow(
    "UNIQUE constraint failed: key_history_segments",
  );
  const stored = (await ownerDb.listWorkspaces(ownerId)).find((entry) => entry.id === id);
  expect(stored).toMatchObject({
    keyVersion: base,
    metadata: workspace.metadata,
    access: workspace.access,
  });
  expect(stored).not.toHaveProperty("history");
  expect(await memberDb.invitation(pending.id, pending.tokenHash, memberId)).toMatchObject({
    keyVersion: base,
  });
  expect(await memberDb.vault(memberId, id)).toBeDefined();
  expect(await ownerDb.workspaceKeyHistory(ownerId, id, base + 1)).toStrictEqual([]);
  await db.delete(schema.keyHistorySegments).where(slot);

  const candidates = [history, segment(id, base, null, "B")];
  const results = await Promise.all(
    candidates.map((candidate) =>
      ownerDb.stopSharing(ownerId, { ...rotation, history: candidate }, base),
    ),
  );
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = candidates[results.indexOf(true)];
  expect((await ownerDb.listWorkspaces(ownerId)).find((entry) => entry.id === id)).toMatchObject({
    keyVersion: base + 1,
    metadata: rotation.metadata,
    access: rotation.access,
    history: winner,
  });
  expect(await ownerDb.workspaceKeyHistory(ownerId, id, base + 1)).toStrictEqual([winner]);
  expect(await memberDb.workspaceKeyHistory(memberId, id, base + 1)).toStrictEqual([]);
  expect(await memberDb.vault(memberId, id)).toBeUndefined();
  expect(await memberDb.invitation(pending.id, pending.tokenHash, memberId)).toBeUndefined();
  expect(await ownerDb.stopSharing(ownerId, { ...rotation, history: winner }, base)).toBe(false);
  expect(await ownerDb.stopSharing(ownerId, rotation, base + 1)).toBe(false);

  const following = segment(id, base + 1, winner.head);
  expect(
    await ownerDb.stopSharing(
      ownerId,
      {
        ...rotation,
        history: { ...following, previous: { ...winner.head, digest: "C".repeat(43) } },
      },
      base + 1,
    ),
  ).toBe(false);
  expect(await ownerDb.stopSharing(ownerId, { ...rotation, history: following }, base + 1)).toBe(
    true,
  );
  expect(await ownerDb.workspaceKeyHistory(ownerId, id, base + 2)).toStrictEqual([
    following,
    winner,
  ]);
});

it("pages approved member and live invitation history within the current generation", async () => {
  const current = 41;
  const { db, ownerDb, memberDb, workspace, invite, ownerId, memberId, deviceId, join } =
    await fixture(current);
  const { id } = workspace;
  const history = [segment(id, 1)];
  while (history.length < current - 1) {
    const { head } = requireValue(history.at(-1));
    history.push(segment(id, head.keyVersion, head));
  }
  const rows = history.map((entry) => ({
    vaultId: id,
    keyVersion: entry.head.keyVersion,
    segment: entry,
  }));
  const descending = history.toReversed();
  const head = descending[0].head;
  await db.batch([
    db.insert(schema.keyHistorySegments).values(rows.slice(0, 32)),
    db.insert(schema.keyHistorySegments).values(rows.slice(32)),
  ]);

  expect(await ownerDb.workspaceKeyHistory(ownerId, id, current)).toStrictEqual(
    descending.slice(0, 32),
  );
  expect(await ownerDb.workspaceKeyHistory(ownerId, id, 9)).toStrictEqual(descending.slice(32));
  expect(await accounts.workspaceKeyHistory(ownerId, id, current)).toStrictEqual([]);
  expect(await ownerDb.workspaceKeyHistory(memberId, id, current)).toStrictEqual([]);
  expect(await memberDb.workspaceKeyHistory(memberId, id, current)).toStrictEqual([]);
  expect((await ownerDb.addInvitation(invite, current, ownerId)).meta.changes).toBe(0);
  expect((await ownerDb.addInvitation(invite, current, ownerId, "B".repeat(43))).meta.changes).toBe(
    0,
  );
  expect((await ownerDb.addInvitation(invite, current, ownerId, head.digest)).meta.changes).toBe(1);

  const token = { id: invite.id, hash: invite.tokenHash, keyVersion: current, atOrBelow: current };
  expect(await accounts.invitationKeyHistory(memberId, token)).toStrictEqual([]);
  expect(await memberDb.invitation(invite.id, invite.tokenHash)).toBeUndefined();
  expect(await memberDb.invitation(invite.id, invite.tokenHash, memberId)).toMatchObject({
    id,
    keyVersion: current,
    history: descending[0],
  });
  expect(await memberDb.invitationKeyHistory(memberId, token)).toStrictEqual(
    descending.slice(0, 32),
  );
  expect(await memberDb.invitationKeyHistory(memberId, { ...token, atOrBelow: 9 })).toStrictEqual(
    descending.slice(32),
  );
  expect(await memberDb.invitationKeyHistory(memberId, { ...token, hash: "wrong" })).toStrictEqual(
    [],
  );
  expect(
    await memberDb.invitationKeyHistory(memberId, { ...token, keyVersion: current - 1 }),
  ).toStrictEqual([]);
  expect(await memberDb.invitationKeyHistory(ownerId, token)).toStrictEqual([]);
  const expired = { ...invite, id: crypto.randomUUID(), expiresAt: Date.now() - 1 };
  expect((await ownerDb.addInvitation(expired, current, ownerId, head.digest)).meta.changes).toBe(
    1,
  );
  expect(await memberDb.invitationKeyHistory(memberId, { ...token, id: expired.id })).toStrictEqual(
    [],
  );

  expect(await memberDb.joinWorkspace(memberId, invite.id, invite.tokenHash, join)).toBe(false);
  expect(
    await memberDb.joinWorkspace(memberId, invite.id, invite.tokenHash, {
      ...join,
      historyDigest: "B".repeat(43),
    }),
  ).toBe(false);
  expect(
    await memberDb.joinWorkspace(memberId, invite.id, invite.tokenHash, {
      ...join,
      historyDigest: head.digest,
    }),
  ).toBe(true);
  expect(await memberDb.invitationKeyHistory(memberId, token)).toStrictEqual([]);
  expect(await memberDb.workspaceKeyHistory(memberId, id, current)).toStrictEqual(
    descending.slice(0, 32),
  );

  const pending = { ...invite, id: crypto.randomUUID() };
  expect((await ownerDb.addInvitation(pending, current, ownerId, head.digest)).meta.changes).toBe(
    1,
  );
  await db.update(schema.devices).set({ status: "revoked" }).where(eq(schema.devices.id, deviceId));
  expect(await memberDb.workspaceKeyHistory(memberId, id, 9)).toStrictEqual([]);
  expect(await memberDb.invitationKeyHistory(memberId, { ...token, id: pending.id })).toStrictEqual(
    [],
  );
  expect(await memberDb.invitation(pending.id, pending.tokenHash, memberId)).toBeUndefined();
});
