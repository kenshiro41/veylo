import { assert, expect, it, vi } from "vite-plus/test";
import { testSession } from "../../../../../tests/fixtures/session";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import * as Y from "yjs";
import { currentDb, registerFixtureHooks, initial } from "@/application/account/vault-auth.fixture";
import { loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import { pageDocument, syncNow, useVault } from "@/application/vault.client";
import { createItem } from "@veylo/core";
import { encryptItem } from "@veylo/crypto";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { requireValue } from "../../../../../tests/fixtures/required";
registerFixtureHooks();
function createCrdtConflictFetch() {
  return vi.fn(async (path: string) => {
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    return syncPullResponse(path, []);
  });
}
it("releases temporary CRDT documents when unrelated conflict histories cannot merge", async () => {
  const item = createItem();
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const local = loadPage(item, item.id);
  const remote = loadPage({ ...item, title: "Remote" }, crypto.randomUUID());
  const localItem = await encryptItem(key, vault.id, 1, item.id, snapshotPage(local));
  const remoteItem = await encryptItem(key, vault.id, 1, item.id, snapshotPage(remote));
  local.doc.destroy();
  remote.doc.destroy();
  await currentDb().save(localItem);
  await currentDb().conflicts.put({
    id: item.id,
    local: localItem,
    remote: remoteItem,
    version: 1,
  });
  vi.stubGlobal("fetch", createCrdtConflictFetch());
  const getMap = vi.spyOn(Y.Doc.prototype, "getMap");
  useVault.setState({ session: testSession() });
  await syncNow();
  const live = pageDocument(item.id).doc;
  const documents = new Set(getMap.mock.contexts);
  expect(documents.size).toBeGreaterThan(1);
  for (const document of documents) {
    assert(document instanceof Y.Doc);
    expect(document.isDestroyed).toBe(document !== live);
  }
  expect(await currentDb().conflicts.count()).toBe(1);
  expect(await currentDb().queue.count()).toBe(1);
});
