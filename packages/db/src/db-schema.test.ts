import { getTableConfig } from "drizzle-orm/sqlite-core";
import { assert, expect, it } from "vite-plus/test";
import { type Workspace } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import {
  registerFixtureHooks,
  accounts,
  items,
  register,
  mutation,
  workspaceJoin,
  rotation,
} from "./db.fixture";
import { D1AccountRepository, D1ItemRepository, database, eq, schema } from "./index";
registerFixtureHooks();
it("keeps declared columns, indexes and foreign keys consistent with the applied migrations", async () => {
  for (const table of Object.values(schema)) {
    const config = getTableConfig(table);
    const columns = await d1.prepare(`PRAGMA table_info(${config.name})`).all<{ name: string }>();
    expect(columns.results.map((column) => column.name)).toStrictEqual(
      config.columns.map((column) => snakeCase(column.name)),
    );
    const indexes = await d1.prepare(`PRAGMA index_list(${config.name})`).all<{ name: string }>();
    for (const index of config.indexes) {
      expect(indexes.results.map((row) => row.name)).toContain(index.config.name);
    }
    const foreignKeys = await d1
      .prepare(`PRAGMA foreign_key_list(${config.name})`)
      .all<{ table: string; from: string; to: string }>();
    expect(foreignKeys.results).toHaveLength(config.foreignKeys.length);
    for (const foreignKey of config.foreignKeys) {
      const {
        columns: candidateColumns,
        foreignColumns: candidateForeignColumns,
        foreignTable: candidateForeignTable,
      } = foreignKey.reference();
      expect(foreignKeys.results).toStrictEqual(
        expect.arrayContaining(
          candidateColumns.map(
            (column, i) =>
              expect.objectContaining({
                from: snakeCase(column.name),
                to: snakeCase(candidateForeignColumns[i].name),
                table: getTableConfig(candidateForeignTable).name,
              }) as unknown,
          ),
        ) as unknown,
      );
    }
  }
});
it("binds writes and replay authorization to the current actor session", async () => {
  const user = await register();
  const scoped = new D1AccountRepository(d1, user.sessionHash);
  const scopedItems = new D1ItemRepository(d1, user.sessionHash);
  const vault = user.bundle.vaults[0];
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    ownerId: user.bundle.id,
    metadata: vault.master,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  };
  await accounts.createWorkspace(user.bundle.id, workspace);
  const invitation = {
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    tokenHash: "token",
    encryptedKey: vault.master,
    expiresAt: Date.now() + 600000,
  };
  await accounts.addInvitation(invitation);
  const pending = crypto.randomUUID();
  await accounts.addDevice({
    id: pending,
    userId: user.bundle.id,
    tokenHash: pending,
    name: "pending",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  const change = mutation(vault.id);
  await items.push(user.bundle.id, change);
  await scoped.assertAuthorized(user.bundle.id);
  const fileId = crypto.randomUUID();
  expect(await scoped.attachmentForUpload(user.bundle.id, fileId)).toBeNull();
  await accounts.removeSession(user.sessionHash);
  await expect(scoped.attachmentForUpload(user.bundle.id, fileId)).rejects.toThrow(
    "SESSION_EXPIRED",
  );
  await assertSessionWriteRejections({
    scoped,
    user,
    pending,
    workspace,
    vault,
    invitation,
    scopedItems,
    change,
  });
  expect(await scoped.advanceCounter(user.credential.id, 0, 1)).toBeUndefined();
  expect(
    (await scoped.updateDeviceName(user.bundle.id, user.deviceId, "revoked write")).meta.changes,
  ).toBe(0);
  expect(
    (
      await scoped.addAttachment({
        id: crypto.randomUUID(),
        userId: user.bundle.id,
        vaultId: vault.id,
        objectKey: "not registered",
        createdAt: Date.now(),
      })
    ).meta.changes,
  ).toBe(0);
  expect((await accounts.account(user.bundle.id))?.bundleVersion).toBe(1);
  expect(await accounts.invitation(invitation.id, invitation.tokenHash)).toBeDefined();
  expect((await items.pull(user.bundle.id, 0)).events).toHaveLength(1);
});
it("checks actor ownership, approval and recent authentication with the D1 clock", async () => {
  const user = await register();
  const regular = new D1AccountRepository(d1, user.sessionHash);
  const recent = new D1AccountRepository(d1, user.sessionHash, 300000);
  await recent.assertAuthorized(user.bundle.id);
  expect((await recent.updateKeys(user.bundle.id, user.bundle, 1))?.bundleVersion).toBe(2);
  await expect(regular.assertAuthorized(crypto.randomUUID())).rejects.toThrow("SESSION_EXPIRED");
  await database(d1)
    .update(schema.sessions)
    .set({ reauthAt: Date.now() - 600000 })
    .where(eq(schema.sessions.id, user.sessionHash));
  await regular.assertAuthorized(user.bundle.id);
  await expect(recent.updateKeys(user.bundle.id, user.bundle, 2)).rejects.toThrow(
    "REAUTH_REQUIRED",
  );
  const next = rotation(user);
  expect(await regular.rotateSession(next)).toBe(true);
  await new D1AccountRepository(d1, next.nextId, 300000).assertAuthorized(user.bundle.id);
  const rotated = new D1AccountRepository(d1, next.nextId);
  await database(d1)
    .update(schema.devices)
    .set({ status: "pending" })
    .where(eq(schema.devices.id, user.deviceId));
  await expect(rotated.assertAuthorized(user.bundle.id)).rejects.toThrow("SESSION_EXPIRED");
  expect(
    (await rotated.updateDeviceName(user.bundle.id, user.deviceId, "pending browser")).meta.changes,
  ).toBe(1);
  expect((await accounts.listDevices(user.bundle.id))[0].name).toBe("pending browser");
  await database(d1)
    .update(schema.devices)
    .set({ status: "approved" })
    .where(eq(schema.devices.id, user.deviceId));
  await database(d1)
    .update(schema.sessions)
    .set({ expiresAt: Date.now() - 1 })
    .where(eq(schema.sessions.id, next.nextId));
  await expect(rotated.assertAuthorized(user.bundle.id)).rejects.toThrow("SESSION_EXPIRED");
});
async function assertSessionWriteRejections({
  scoped,
  user,
  pending,
  workspace,
  vault,
  invitation,
  scopedItems,
  change,
}: {
  scoped: D1AccountRepository;
  user: Awaited<ReturnType<typeof register>>;
  pending: `${string}-${string}-${string}-${string}-${string}`;
  workspace: Workspace;
  vault: Awaited<ReturnType<typeof register>>["bundle"]["vaults"][number];
  invitation: Parameters<typeof accounts.addInvitation>[0];
  scopedItems: D1ItemRepository;
  change: ReturnType<typeof mutation>;
}) {
  const writes = [
    () =>
      scoped.addChallenge({
        id: randomId,
        purpose: "reauth",
        challenge: "challenge",
        userId: user.bundle.id,
        sessionId: user.sessionHash,
        deviceId: pending,
        expiresAt: Date.now() + 60000,
      }),
    () => scoped.updateKeys(user.bundle.id, user.bundle, 1),
    () => scoped.updateDisplayName(user.bundle.id, vault.master),
    () => scoped.removeSessions(user.bundle.id),
    () => scoped.changeDevice(user.bundle.id, pending, "approve"),
    () => scoped.createWorkspace(user.bundle.id, { ...workspace, id: crypto.randomUUID() }),
    () =>
      scoped.renameWorkspace(user.bundle.id, workspace.id, {
        metadata: vault.recovery,
        keyVersion: 1,
      }),
    () => scoped.stopSharing(user.bundle.id, { ...workspace, metadata: vault.recovery }, 1),
    () => scoped.addInvitation({ ...invitation, id: crypto.randomUUID() }, 1, user.bundle.id),
    () =>
      scoped.joinWorkspace(
        user.bundle.id,
        invitation.id,
        invitation.tokenHash,
        workspaceJoin(user.bundle),
      ),
    () => scoped.recordActivity(user.bundle.id),
    () => scopedItems.push(user.bundle.id, mutation(vault.id)),
    () => scopedItems.push(user.bundle.id, change),
  ];
  const randomId = crypto.randomUUID();
  for (const write of writes) await expect(write()).rejects.toThrow("SESSION_EXPIRED");
}
const snakeCase = (value: string) =>
  value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
it("checks the live session and keeps the latest cursor scoped to personal notes or a workspace", async () => {
  const { bundle, sessionHash } = await register();
  const vault = bundle.vaults[0];
  const work = {
    id: crypto.randomUUID(),
    ownerId: bundle.id,
    metadata: null,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  };
  await accounts.createWorkspace(bundle.id, work);
  expect(await items.head(bundle.id)).toBe(0);
  const personal = await items.push(bundle.id, mutation(vault.id));
  const shared = await items.push(bundle.id, mutation(work.id));
  assert(personal.ok, "Fixture save failed");
  assert(shared.ok, "Fixture save failed");
  expect(await items.head(bundle.id)).toBe(personal.event.cursor);
  expect(await items.head(bundle.id, work.id)).toBe(shared.event.cursor);
  expect(await accounts.roomAccount(sessionHash, bundle.id, work.id)).toMatchObject({
    ownerId: bundle.id,
    bundleVersion: 1,
  });
  await accounts.removeSession(sessionHash);
  expect(await accounts.roomAccount(sessionHash, bundle.id)).toBeUndefined();
});

it("stores and updates encrypted display names strictly within the authorized account boundary", async () => {
  const first = await register();
  const second = await register();
  const firstScoped = new D1AccountRepository(d1, first.sessionHash);
  const envelope = first.bundle.vaults[0].master;
  expect((await accounts.account(first.bundle.id))?.encryptedDisplayName).toBeNull();
  expect(await firstScoped.updateDisplayName(first.bundle.id, envelope)).toBe(true);
  expect((await accounts.account(first.bundle.id))?.encryptedDisplayName).toStrictEqual(envelope);
  await expect(firstScoped.updateDisplayName(second.bundle.id, envelope)).rejects.toThrow(
    "SESSION_EXPIRED",
  );
  expect((await accounts.account(second.bundle.id))?.encryptedDisplayName).toBeNull();
});
