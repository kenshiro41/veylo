import { testSession } from "../../../../../tests/fixtures/session";
import { vi, expect, it } from "vite-plus/test";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { registerFixtureHooks, initial } from "@/application/account/vault-auth.fixture";
import { requireValue } from "../../../../../tests/fixtures/required";
import * as Y from "yjs";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { encryptItem } from "@veylo/crypto";
import { createItem } from "@veylo/core";
import { loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import { db, pageDocument, syncNow, useVault } from "@/application/vault.client";
registerFixtureHooks();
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
  await db.save(localItem);
  await db.conflicts.put({ id: item.id, local: localItem, remote: remoteItem, version: 1 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, []);
    }),
  );
  const getMap = vi.spyOn(Y.Doc.prototype, "getMap");
  useVault.setState({ session: testSession() });
  await syncNow();
  const live = pageDocument(item.id).doc;
  const documents = new Set(getMap.mock.contexts);
  expect(documents.size).toBeGreaterThan(1);
  for (const document of documents) {
    if (!(document instanceof Y.Doc)) throw new Error("Expected a Y.Doc receiver");
    expect(document.isDestroyed).toBe(document !== live);
  }
  expect(await db.conflicts.count()).toBe(1);
  expect(await db.queue.count()).toBe(1);
});
