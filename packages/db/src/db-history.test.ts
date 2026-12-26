import { expect, it, vi } from "vite-plus/test";
import { d1 } from "../../../tests/fixtures/d1";
import { registerFixtureHooks, accounts, register, mutation } from "./db.fixture";
import { D1ItemRepository } from "./index";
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
  const saved = await history.push(owner.bundle.id, shared, member.bundle.id);
  expect(saved).toMatchObject({ ok: true, event: { version: 1, mutationId: shared.id } });
  await d1
    .prepare("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = ?")
    .bind(workspaceId)
    .run();
  await expect(history.push(owner.bundle.id, shared, member.bundle.id)).rejects.toThrow(
    "WORKSPACE_READ_ONLY",
  );
  const first = await history.pull(member.bundle.id, 0, workspaceId);
  expect(first.events.map((event) => event.mutationId)).toEqual([shared.id]);
  await d1
    .prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?")
    .bind(workspaceId, member.bundle.id)
    .run();
  await expect(history.pull(member.bundle.id, first.cursor, workspaceId)).rejects.toThrow(
    "ITEM_NOT_FOUND",
  );
  const ownerHistory = new D1ItemRepository(d1, owner.sessionHash);
  expect((await ownerHistory.pull(owner.bundle.id, 0, workspaceId)).events).toEqual(first.events);
  await d1.prepare("UPDATE vaults SET key_version = 2 WHERE id = ?").bind(workspaceId).run();
  await expect(ownerHistory.push(owner.bundle.id, shared)).rejects.toThrow("KEY_REFRESH_REQUIRED");
  expect((await ownerHistory.pull(owner.bundle.id, 0, workspaceId)).events).toEqual(first.events);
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
  if (!created.ok) throw new Error("Expected page creation");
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
  expect(await repository.push(userId, title)).toEqual(renamed);
  expect((await repository.pullStream(userId, 0, undefined, first.item.id)).events).toHaveLength(3);
  expect((await repository.pullStream(userId, 0)).events.map((event) => event.version)).toEqual([
    1, 3, 1,
  ]);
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
  expect(history.events.map((event) => event.version)).toEqual(
    Array.from({ length: 21 }, (_, index) => index + 1),
  );
  const queries = vi.spyOn(d1, "prepare");
  try {
    await repository.push(owner.bundle.id, mutation(vaultId, page.item.id, 21));
    const statements = queries.mock.results.slice();
    const plans: string[] = [];
    for (const statement of statements) {
      if (statement.type !== "return") throw new Error("Query preparation failed");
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
  } finally {
    queries.mockRestore();
  }
});
