import { it, expect } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { accounts, register, registerFixtureHooks } from "./db.fixture";

registerFixtureHooks();

it("個人保管庫の所有者だけが共有を管理でき、停止・期限切れ後に同じIDを再発行できない", async () => {
  const { bundle } = await register();
  const other = (await register()).bundle.id;
  const userId = bundle.id;
  const vaultId = requireValue(bundle.vaults.find((v) => v.kind === "notes")).id;
  const pageId = crypto.randomUUID();
  const id = crypto.randomUUID();
  const input = {
    id,
    userId,
    vaultId,
    pageId,
    createdAt: Date.now() - 1000,
    expiresAt: null,
    envelope: { v: 1 as const, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
  };
  expect(await accounts.createShare({ ...input, userId: other })).toBe(false);
  expect(await accounts.createShare(input)).toBe(true);
  expect(await accounts.listShares(other, vaultId, pageId)).toStrictEqual([]);
  expect(await accounts.deleteShare(id, other)).toBe(false);
  expect((await accounts.share(id))?.envelope).toStrictEqual(input.envelope);
  const second = {
    ...input,
    id: crypto.randomUUID(),
    pageId: crypto.randomUUID(),
    createdAt: Date.now(),
  };
  expect(await accounts.createShare(second)).toBe(true);
  expect(await accounts.listShares(other, vaultId)).toStrictEqual([]);
  expect(await accounts.listShares(userId, other)).toStrictEqual([]);
  const metadata = {
    id: second.id,
    pageId: second.pageId,
    createdAt: second.createdAt,
    expiresAt: null,
  };
  expect(await accounts.listShares(userId, vaultId)).toStrictEqual([
    metadata,
    { id, pageId, createdAt: input.createdAt, expiresAt: null },
  ]);
  expect(await accounts.listShares(userId, vaultId, pageId)).toStrictEqual([
    { id, pageId, createdAt: input.createdAt, expiresAt: null },
  ]);
  expect(await accounts.deleteShare(id, userId)).toBe(true);
  expect((await accounts.share(id))?.envelope).toBeNull();
  expect(await accounts.createShare(input)).toBe(false);
  const expired = { ...input, id: crypto.randomUUID(), expiresAt: Date.now() - 1 };
  expect(await accounts.createShare(expired)).toBe(true);
  expect(await accounts.listShares(userId, vaultId, pageId)).toStrictEqual([]);
  expect(await accounts.listShares(userId, vaultId)).toStrictEqual([metadata]);
  await accounts.removeExpiredAuthData();
  expect((await accounts.share(expired.id))?.envelope).toBeNull();
  expect(await accounts.createShare({ ...expired, expiresAt: null })).toBe(false);
});
