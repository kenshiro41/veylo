import { registerFixtureHooks, accounts, items, register, mutation } from "./db.fixture";
import { D1ItemRepository } from "./index";
import { d1 } from "../../../tests/fixtures/d1";
import { expect, it } from "vite-plus/test";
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
  const shared = mutation(workspaceId);
  await items.push(owner.bundle.id, shared);
  const history = new D1ItemRepository(d1, member.sessionHash);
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
  await d1.prepare("UPDATE vaults SET deleted = 1 WHERE id = ?").bind(workspaceId).run();
  await expect(ownerHistory.pull(owner.bundle.id, first.cursor, workspaceId)).rejects.toThrow(
    "ITEM_NOT_FOUND",
  );
  await accounts.removeSession(member.sessionHash);
  await expect(history.pull(member.bundle.id, 0)).rejects.toThrow("SESSION_EXPIRED");
});
