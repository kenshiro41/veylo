import { assert, expect, it, vi } from "vite-plus/test";
import { testSession } from "../../../../../tests/fixtures/session";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import * as Y from "yjs";
import { currentDb, registerFixtureHooks, initial } from "@/application/account/vault-auth.fixture";
import {
  loadPage,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { lockVault, openVault, pageDocument, syncNow, useVault } from "@/application/vault.client";
import { createItem } from "@veylo/core";
import { encryptItem } from "@veylo/crypto";
import { isRecord } from "@veylo/shared";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { routeFetch } from "../../../../../tests/fixtures/http";
import { requireValue } from "../../../../../tests/fixtures/required";
function withLegacyShowPreview(block: unknown) {
  if (!isRecord(block) || !isRecord(block.props)) throw new Error("Missing media block");
  return { ...block, props: { ...block.props, showPreview: true } };
}

registerFixtureHooks();
it("unlocks a vault whose first page contains legacy media previews", async () => {
  const item = createItem();
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const blocks = ["image", "video", "audio"].map((type) => ({
    type,
    props: { url: "veylo-file:" + type },
  }));
  const page = loadPage({ ...item, blocks }, item.id);
  prepareBody(page);
  const snapshot = snapshotPage(page);
  page.doc.destroy();
  const legacy = snapshot.blocks.map(withLegacyShowPreview);
  await currentDb().save(
    await encryptItem(key, vault.id, 1, item.id, { ...snapshot, blocks: legacy }),
  );
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().phase).toBe("open");
  expect(readPage(pageDocument(item.id)).blocks).toStrictEqual(snapshot.blocks);
});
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
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
        "/api/workspaces": () => Response.json([]),
      },
      (path) => syncPullResponse(path, []),
    ),
  );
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
