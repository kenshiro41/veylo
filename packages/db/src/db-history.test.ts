import { assert, expect, it, onTestFinished, vi } from "vite-plus/test";
import { d1 } from "../../../tests/fixtures/d1";
import { registerFixtureHooks, accounts, register, mutation } from "./db.fixture";
import { D1ItemRepository, retireAttachments } from "./index";
registerFixtureHooks();
it("authorizes each history page against the current session and membership", async () => {
  const owner = await register();
  const member = await register();
  const vault = owner.bundle.vaults[0];
  const workspaceId = crypto.randomUUID();
  await accounts.createWorkspace(owner.bundle.id, {
    id: workspaceId,
    ownerId: owner.bundle.id,
    metadata: null,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  });
  await d1
    .prepare(
      "INSERT INTO workspace_members (id, workspace_id, user_id, access) VALUES (?, ?, ?, ?)",
    )
    .bind(crypto.randomUUID(), workspaceId, member.bundle.id, "{}")
    .run();
  const history = new D1ItemRepository(d1, member.sessionHash);
  const shared = mutation(workspaceId);
  shared.item.deleted = true;
  const saved = await history.push(owner.bundle.id, shared, member.bundle.id);
  expect(saved).toMatchObject({ ok: true, event: { version: 1, mutationId: shared.id } });
  const purge = mutation(workspaceId, shared.item.id, 1);
  purge.item.deleted = true;
  purge.item.navigation = { ...purge.item.content, purged: true };
  expect(await history.push(owner.bundle.id, purge, member.bundle.id)).toMatchObject({
    ok: false,
    version: 1,
  });
  await d1
    .prepare("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = ?")
    .bind(workspaceId)
    .run();
  await expect(history.push(owner.bundle.id, shared, member.bundle.id)).rejects.toThrow(
    "WORKSPACE_READ_ONLY",
  );
  const first = await history.pull(member.bundle.id, 0, workspaceId);
  expect(first.events.map((event) => event.mutationId)).toStrictEqual([shared.id]);
  await d1
    .prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?")
    .bind(workspaceId, member.bundle.id)
    .run();
  await expect(history.pull(member.bundle.id, first.cursor, workspaceId)).rejects.toThrow(
    "ITEM_NOT_FOUND",
  );
  const ownerHistory = new D1ItemRepository(d1, owner.sessionHash);
  expect((await ownerHistory.pull(owner.bundle.id, 0, workspaceId)).events).toStrictEqual(
    first.events,
  );
  await d1.prepare("UPDATE vaults SET key_version = 2 WHERE id = ?").bind(workspaceId).run();
  await expect(ownerHistory.push(owner.bundle.id, shared)).rejects.toThrow("KEY_REFRESH_REQUIRED");
  expect((await ownerHistory.pull(owner.bundle.id, 0, workspaceId)).events).toStrictEqual(
    first.events,
  );
  await d1.prepare("UPDATE vaults SET deleted = 1 WHERE id = ?").bind(workspaceId).run();
  await expect(ownerHistory.pull(owner.bundle.id, first.cursor, workspaceId)).rejects.toThrow(
    "ITEM_NOT_FOUND",
  );
  await accounts.removeSession(member.sessionHash);
  await expect(history.pull(member.bundle.id, 0)).rejects.toThrow("SESSION_EXPIRED");
});

it("retains the original navigation predecessor when replaying an older save", async () => {
  const owner = await register();
  const userId = owner.bundle.id;
  const vaultId = owner.bundle.vaults[0].id;
  const repository = new D1ItemRepository(d1, owner.sessionHash);
  const first = mutation(vaultId);
  first.item.navigation = first.item.content;
  const created = await repository.push(userId, first);
  assert(created.ok, "Expected page creation");
  expect(created.navigationPrevious).toBe(0);

  const body = mutation(vaultId, first.item.id, 1);
  body.item.content.data = "BBBB";
  body.item.navigation = first.item.navigation;
  expect(await repository.push(userId, body)).toMatchObject({
    ok: true,
    navigationPrevious: null,
  });
  const title = mutation(vaultId, first.item.id, 2);
  title.item.navigation = body.item.content;
  const renamed = await repository.push(userId, title);
  expect(renamed).toMatchObject({ ok: true, navigationPrevious: created.event.cursor });

  await repository.push(userId, mutation(vaultId));
  expect(await repository.push(userId, title)).toStrictEqual(renamed);
  expect((await repository.pullStream(userId, 0, undefined, first.item.id)).events).toHaveLength(3);
  expect(
    (await repository.pullStream(userId, 0)).events.map((event) => event.version),
  ).toStrictEqual([1, 3, 1]);
});

it("updates a page without reading through its previous revisions", async () => {
  const owner = await register();
  const vaultId = owner.bundle.vaults[0].id;
  const page = mutation(vaultId);
  const repository = new D1ItemRepository(d1, owner.sessionHash);
  await repository.push(owner.bundle.id, page);
  for (let version = 1; version <= 20; version++) {
    const edit = mutation(vaultId, page.item.id, version);
    expect(await repository.push(owner.bundle.id, edit)).toMatchObject({
      ok: true,
      event: { version: version + 1, item: edit.item },
    });
  }
  const history = await repository.pull(owner.bundle.id, 0);
  expect(history.events.map((event) => event.version)).toStrictEqual(
    Array.from({ length: 21 }, (_, index) => index + 1),
  );
  const queries = vi.spyOn(d1, "prepare");
  onTestFinished(() => queries.mockRestore());
  await repository.push(owner.bundle.id, mutation(vaultId, page.item.id, 21));
  const statements = queries.mock.results.slice();
  const plans: string[] = [];
  for (const statement of statements) {
    assert(statement.type === "return", "Query preparation failed");
    const { sql, params } = statement.value;
    const plan = await d1
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...params)
      .all<{ detail: string }>();
    plans.push(...plan.results.map((row) => row.detail));
  }
  const details = plans.join("\n");
  expect(details).toContain("INDEX events_item_version (item_id=?)");
  expect(details).toContain("INTEGER PRIMARY KEY (rowid=?)");
  expect(details).not.toMatch(/\bSCAN (previous|sync_events|prev|write_budgets)\b/);
});

it("only retires a matching deleted head and prevents resurrection without removing history", async () => {
  const owner = await register();
  const userId = owner.bundle.id;
  const vaultId = owner.bundle.vaults[0].id;
  const repository = new D1ItemRepository(d1, owner.sessionHash);
  const first = mutation(vaultId);
  first.item.deleted = false;
  await repository.push(userId, first);
  const id = first.item.id;
  const purge = mutation(vaultId, id, 1);
  purge.item.deleted = true;
  purge.item.navigation = { ...purge.item.content, purged: true };
  expect(await repository.push(userId, purge)).toMatchObject({ ok: false, version: 1 });
  const trash = mutation(vaultId, id, 1);
  trash.item.deleted = true;
  await repository.push(userId, trash);
  expect(await repository.push(userId, purge)).toMatchObject({ ok: false, version: 2 });
  purge.baseVersion = 2;
  const saved = await repository.push(userId, purge);
  expect(saved).toMatchObject({ ok: true, event: { version: 3 } });
  expect(await repository.push(userId, purge)).toStrictEqual(saved);
  assert(saved.ok);
  const assetId = crypto.randomUUID();
  const file = {
    id: assetId,
    userId,
    vaultId,
    objectKey: `${userId}/${assetId}/${crypto.randomUUID()}`,
    createdAt: Date.now(),
  };
  await accounts.addAttachment(file);
  const collect = (cursor: number) =>
    retireAttachments(d1, { id: owner.sessionHash, userId }, { vaultId, cursor, ids: [assetId] });
  expect(await collect(saved.event.cursor - 1)).toStrictEqual([]);
  const other = crypto.randomUUID();
  await d1
    .prepare(
      "insert into devices (id,user_id,token_hash,name,status,created_at,last_seen_at) values (?,?,?,'second','approved',1,1)",
    )
    .bind(other, userId, crypto.randomUUID())
    .run();
  expect(await collect(saved.event.cursor)).toStrictEqual([]);
  await d1.prepare("update devices set status='revoked' where id=?").bind(other).run();
  expect(await accounts.attachment(assetId)).toStrictEqual(file);
  expect(await collect(saved.event.cursor)).toStrictEqual([
    { id: assetId, objectKey: file.objectKey },
  ]);
  expect(await accounts.attachment(assetId)).toBeUndefined();
  await accounts.addAttachment(file);
  expect(await accounts.attachment(assetId)).toBeUndefined();
  expect(await repository.push(userId, mutation(vaultId, id, 3))).toMatchObject({
    ok: false,
    version: 3,
  });
  expect((await repository.pull(userId, 0)).events).toHaveLength(3);
  expect((await repository.pullStream(userId, 0)).events.at(-1)).toMatchObject({
    item: purge.item,
  });
});
