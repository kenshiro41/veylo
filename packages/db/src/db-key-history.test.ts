import { expect, it } from "vite-plus/test";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import { d1 } from "../../../tests/fixtures/d1";
import { accounts, register, registerFixtureHooks } from "./db.fixture";
import { database, eq, schema, D1AccountRepository } from "./index";

registerFixtureHooks();

function historySegment(vaultId: string, keyVersion: number): KeyHistorySegment {
  const digest = "A".repeat(43);
  return {
    v: 1,
    kind: "personal",
    vaultId,
    head: { keyVersion, digest },
    previous: keyVersion > 2 ? { keyVersion: keyVersion - 1, digest } : null,
    keyVersions: [keyVersion - 1],
    envelope: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
  };
}

it("pages personal key history by generation and checks current approval on every page", async () => {
  const owner = await register(40);
  const other = await register();
  const userId = owner.bundle.id;
  const vault = owner.bundle.vaults[0];
  const db = database(d1);
  const repository = new D1AccountRepository(d1, owner.sessionHash);
  const rows = Array.from({ length: 40 }, (_, index) => {
    const keyVersion = index + 2;
    return { vaultId: vault.id, keyVersion, segment: historySegment(vault.id, keyVersion) };
  });

  expect(await repository.personalKeyHistory(userId, vault.id, vault.keyVersion)).toStrictEqual([]);
  await db.batch([
    db.insert(schema.keyHistorySegments).values(rows.slice(0, 32)),
    db.insert(schema.keyHistorySegments).values(rows.slice(32)),
  ]);

  const descending = rows.toReversed().map(({ segment }) => segment);
  const first = await repository.personalKeyHistory(userId, vault.id, vault.keyVersion);
  expect(first).toStrictEqual(descending.slice(0, 32));
  expect(await repository.personalKeyHistory(userId, vault.id, 9)).toStrictEqual(
    descending.slice(32),
  );
  expect(await repository.personalKeyHistory(userId, vault.id, 1)).toStrictEqual([]);
  expect(await accounts.personalKeyHistory(userId, vault.id, vault.keyVersion)).toStrictEqual([]);
  const otherRepository = new D1AccountRepository(d1, other.sessionHash);
  expect(
    await otherRepository.personalKeyHistory(userId, vault.id, vault.keyVersion),
  ).toStrictEqual([]);
  expect(
    await otherRepository.personalKeyHistory(other.bundle.id, vault.id, vault.keyVersion),
  ).toStrictEqual([]);

  await db
    .update(schema.devices)
    .set({ status: "revoked" })
    .where(eq(schema.devices.id, owner.deviceId));
  expect(await repository.personalKeyHistory(userId, vault.id, 9)).toStrictEqual([]);
});

it("excludes a shared vault even from its owner's personal key history", async () => {
  const owner = await register();
  const userId = owner.bundle.id;
  const vault = owner.bundle.vaults[0];
  const repository = new D1AccountRepository(d1, owner.sessionHash);
  const id = crypto.randomUUID();
  await repository.createWorkspace(userId, {
    id,
    ownerId: userId,
    metadata: null,
    access: { vaultId: vault.id, keyVersion: vault.keyVersion, wrappedKey: vault.master },
  });
  const db = database(d1);
  await db.insert(schema.keyHistorySegments).values({
    vaultId: id,
    keyVersion: 2,
    segment: { ...historySegment(id, 2), kind: "workspace" },
  });
  expect(await repository.personalKeyHistory(userId, id, 2)).toStrictEqual([]);
});

it("publishes the history and generation together across concurrent, stale and failed updates", async () => {
  const owner = await register(100);
  const { bundle } = owner;
  const [before, ...remaining] = bundle.vaults;
  const legacyRecovery = [...before.previous, before].map(({ keyVersion, recovery }) => ({
    keyVersion,
    recovery,
  }));
  const archive = historySegment(before.id, 102);
  archive.previous = null;
  archive.keyVersions = legacyRecovery.map(({ keyVersion }) => keyVersion);
  archive.envelope.data = "A".repeat(Math.ceil(((101 * 32 + 16) * 4) / 3));
  const migrated = { ...before, keyVersion: 102, previous: [], legacyRecovery, history: archive };
  const next = { ...bundle, vaults: [migrated, ...remaining] };
  const repository = new D1AccountRepository(d1, owner.sessionHash);
  const db = database(d1);

  const incomplete = { ...migrated, legacyRecovery: legacyRecovery.slice(1) };
  expect(
    await repository.updateKeys(bundle.id, { ...next, vaults: [incomplete, ...remaining] }, 1),
  ).toBeUndefined();
  expect(await repository.personalKeyHistory(bundle.id, before.id, 102)).toStrictEqual([]);
  const outcomes = await Promise.all([
    repository.updateKeys(bundle.id, next, 1),
    repository.updateKeys(bundle.id, next, 1),
  ]);
  expect(outcomes.filter(Boolean)).toHaveLength(1);
  expect(await repository.personalKeyHistory(bundle.id, before.id, 102)).toStrictEqual([archive]);
  expect(await repository.updateKeys(bundle.id, bundle, 2)).toBeUndefined();

  const head = historySegment(before.id, 103);
  const following = {
    ...next,
    vaults: [{ ...migrated, keyVersion: 103, history: head }, ...remaining],
  };
  const slot = { vaultId: before.id, keyVersion: 103, segment: head };
  await db.insert(schema.keyHistorySegments).values(slot);
  await expect(repository.updateKeys(bundle.id, following, 2)).rejects.toMatchObject({
    cause: {
      message: expect.stringContaining("UNIQUE constraint failed: key_history_segments") as unknown,
    },
  });
  expect((await repository.account(bundle.id))?.bundle).toStrictEqual(next);
  expect((await repository.vault(bundle.id, before.id))?.keyVersion).toBe(102);
  await db.delete(schema.keyHistorySegments).where(eq(schema.keyHistorySegments.keyVersion, 103));
  expect((await repository.updateKeys(bundle.id, following, 2))?.bundleVersion).toBe(3);
  expect(await repository.personalKeyHistory(bundle.id, before.id, 103)).toStrictEqual([
    head,
    archive,
  ]);
});
