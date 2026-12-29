import { afterEach, expect, it, vi } from "vite-plus/test";
import * as crdt from "@/application/pages/page-crdt.client";
import { VaultSyncConflicts } from "@/application/sync/vault-sync-conflicts.client";
import { VaultRuntime } from "@/application/vault-state.client";
import { createItem } from "@veylo/core";
import { encryptedItem } from "../../../../../tests/fixtures/encrypted";

const pages: crdt.PageDocument[] = [];
afterEach(() => {
  for (const page of pages.splice(0)) page.doc.destroy();
});

function setup() {
  const runtime = new VaultRuntime();
  const item = createItem();
  const row = { id: item.id, item: encryptedItem({ id: item.id }), version: 1, localOrder: 1 };
  const remote = crdt.loadPage(item, crypto.randomUUID());
  const candidate = crdt.loadPage(item, row.item.revisionId);
  pages.push(remote, candidate);
  runtime.crdt = { ...crdt, loadPage: () => candidate };
  const conflicts = new VaultSyncConflicts(
    runtime,
    {
      reading: { assertPageIdentity: vi.fn() },
      scope: { notesVault: vi.fn() },
      transition: { isOpenGeneration: vi.fn() },
    },
    vi.fn(),
  );
  return {
    merge: () => conflicts.mergeConflictPage(item, row, remote),
    candidate,
    remote,
    runtime,
  };
}
it("destroys only the temporary candidate for unrelated histories", () => {
  const { merge, candidate, remote } = setup();
  expect(merge()).toBeUndefined();
  expect(candidate.doc.isDestroyed).toBe(true);
  expect(remote.doc.isDestroyed).toBe(false);
});
it("releases the candidate and propagates a failed merge", () => {
  const { merge, candidate, remote, runtime } = setup();
  runtime.crdt = {
    ...crdt,
    loadPage: () => candidate,
    mergePage: () => {
      throw new Error("invalid update");
    },
  };
  expect(merge).toThrow("invalid update");
  expect(candidate.doc.isDestroyed).toBe(true);
  expect(remote.doc.isDestroyed).toBe(false);
});
