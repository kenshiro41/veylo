import { testSession } from "./fixtures/session";
import { expect, it, vi } from "vitest";
import {
  db,
  switchWorkspace,
  syncNow,
  useVault,
  watchVault,
} from "../apps/web/src/application/vault.client";
import { createItem } from "../packages/core/src/index";
import { encryptItem, newWorkspace } from "../packages/crypto/src/index";
import {
  keyBundleSchema,
  syncFingerprint,
  workspaceFingerprint,
  type Workspace,
} from "../packages/shared/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { requireValue } from "./fixtures/required";
import { initial, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

function personalWorkspace(): Workspace {
  return { id: initial.bundle.vaults[0].id, ownerId: initial.bundle.id, metadata: null };
}

async function status(cursor: number, workspaces: Workspace[], version = 1) {
  return {
    type: "status",
    cursor,
    keys: await syncFingerprint([version, keyBundleSchema.parse(initial.bundle)]),
    workspaces: await workspaceFingerprint(workspaces),
  };
}

function watch() {
  let deliver: ((event: { data: string }) => void) | undefined;
  vi.stubGlobal(
    "WebSocket",
    class {
      addEventListener(type: string, handler: typeof deliver) {
        if (type === "message") deliver = handler;
      }
      close() {}
    },
  );
  const stop = requireValue(watchVault());
  return {
    stop,
    send: (message: unknown) => requireValue(deliver)({ data: JSON.stringify(message) }),
  };
}

async function cloud(workspaces = [personalWorkspace()]) {
  await db.meta.bulkPut([
    { key: "keyVersion", value: 1 },
    { key: "workspaces", value: workspaces },
  ]);
  useVault.setState({ session: testSession() });
}

it("pulls durable history for changes missed by notifications and ignores older or duplicate hints", async () => {
  await cloud();
  const vaultId = personalWorkspace().id;
  const item = { ...createItem(), title: "Another page" };
  const ciphertext = await encryptItem(
    requireValue(initial.keys.get(vaultId)),
    vaultId,
    1,
    item.id,
    item,
  );
  const fetch = vi.fn(async (path: string) =>
    syncPullResponse(path, [syncEvent(ciphertext, 1, 4)]),
  );
  vi.stubGlobal("fetch", fetch);
  const { send, stop } = watch();
  try {
    send(await status(4, [personalWorkspace()]));
    await expect.poll(() => useVault.getState().items).toEqual([item]);
    send({ type: "sync", pageId: item.id, cursor: 4 });
    send({ type: "sync", pageId: item.id, cursor: 2 });
    send(await status(4, [personalWorkspace()]));
    await expect.poll(async () => (await db.meta.get("cursor"))?.value).toBe(4);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/sync?cursor=0"]);
  } finally {
    stop();
  }
});

it("refreshes only the changed key bundle and rejects a later key-version rollback", async () => {
  await cloud();
  let version = 2;
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/workspaces") return Response.json([personalWorkspace()]);
    if (path.startsWith("/api/sync?")) return syncPullResponse(path, []);
    return Response.json({ bundle: initial.bundle, version });
  });
  vi.stubGlobal("fetch", fetch);
  const { send, stop } = watch();
  try {
    send(await status(0, [personalWorkspace()], 2));
    await expect.poll(async () => (await db.meta.get("keyVersion"))?.value).toBe(2);
    version = 1;
    send(await status(0, [personalWorkspace()]));
    await expect.poll(() => useVault.getState().error).toContain("巻き戻し");
    expect((await db.meta.get("keyVersion"))?.value).toBe(2);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/keys", "/api/keys"]);
    version = 2;
    await syncNow();
  } finally {
    stop();
  }
});

it("refreshes a removed workspace and returns to personal notes", async () => {
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Shared");
  await db.meta.put({ key: "workspaces", value: [personalWorkspace(), workspace] });
  await switchWorkspace(workspace.id);
  await cloud([personalWorkspace(), workspace]);
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([personalWorkspace()]);
    return syncPullResponse(path, []);
  });
  vi.stubGlobal("fetch", fetch);
  const { send, stop } = watch();
  try {
    send(await status(0, [personalWorkspace()]));
    await expect.poll(() => useVault.getState().workspaceId).toBe(personalWorkspace().id);
    expect(useVault.getState().workspaces.map((entry) => entry.id)).toEqual([
      personalWorkspace().id,
    ]);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/workspaces"]);
  } finally {
    stop();
  }
});

it("checks history when a saved ACK is newer than the server head and the pull cursor", async () => {
  await cloud();
  const vaultId = personalWorkspace().id;
  await db.meta.put({ key: `sync-head:${vaultId}`, value: 4 });
  const fetch = vi.fn(async (path: string) => syncPullResponse(path, []));
  vi.stubGlobal("fetch", fetch);
  const { send, stop } = watch();
  try {
    send(await status(0, [personalWorkspace()]));
    await expect.poll(() => useVault.getState().error).toContain("同期履歴の欠落");
    expect(await db.meta.get("cursor")).toBeUndefined();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/sync?cursor=0"]);
  } finally {
    stop();
  }
});
