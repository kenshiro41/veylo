import type * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { EDITOR_LOCK_HELD_MESSAGE } from "@/application/lifecycle/editor-lock.client";
import {
  readPendingRotation,
  writePendingRotation,
} from "@/application/lifecycle/pending-rotation.client";
import {
  activeStore,
  backup,
  connectKeys,
  lockVault,
  openVault,
  restore,
  rotate,
  save,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import { rotateVaultWithNewAccessKey } from "../../../../../packages/crypto/src/index";
import type { keyBundleSchema } from "../../../../../packages/shared/src/index";
import { requireValue } from "../../../../../packages/shared/src/index";
import {
  setupVirtualPasskey,
  createDeferred,
  holdExternalEditorLock,
  isEditorLockAvailable,
  createOpenedLocalVault,
  setupCloudRotateFixture,
  stubRoutedKeysFetch,
  registerLockHooks,
} from "./editor-lock.fixture";

vi.mock(
  "@simplewebauthn/browser",
  async () => (await import("@/application/account/passkey-mock")).webauthn,
);

registerLockHooks();

function parseBaseVersion(body: BodyInit | null | undefined) {
  if (typeof body !== "string") return -1;
  const match = /"baseVersion":(\d+)/.exec(body);
  return match ? Number(match[1]) : -1;
}

function stubVersionedFenceFetch(bundle: v.InferOutput<typeof keyBundleSchema>) {
  let fenceCalls = 0;
  let serverVersion = 1;
  stubRoutedKeysFetch({
    "POST /api/keys/fence": () => {
      fenceCalls++;
      serverVersion++;
      return Response.json({ bundle, version: serverVersion });
    },
    "POST /api/keys": (_path, init) => {
      if (parseBaseVersion(init?.body) !== serverVersion) {
        return Response.json({ error: "KEY_CONFLICT" }, { status: 409 });
      }
      serverVersion++;
      return Response.json({ version: serverVersion });
    },
  });
  return {
    getFenceCalls: () => fenceCalls,
    getServerVersion: () => serverVersion,
  };
}

function stubDelayedKeysGetFetch(
  bundle: v.InferOutput<typeof keyBundleSchema>,
  started: ReturnType<typeof createDeferred>,
  gate: ReturnType<typeof createDeferred>,
) {
  stubRoutedKeysFetch({
    "/api/keys": async () => {
      started.resolve();
      await gate.promise;
      return Response.json({ bundle, version: 1 });
    },
  });
}

function stubDelayedV2WithV3GetFetch(
  v3Bundle: v.InferOutput<typeof keyBundleSchema>,
  routes: Map<string, () => Response>,
  postStarted: ReturnType<typeof createDeferred>,
  delayedV2Response: ReturnType<typeof createDeferred>,
) {
  stubRoutedKeysFetch(
    {
      "POST /api/keys": async () => {
        postStarted.resolve();
        await delayedV2Response.promise;
        return Response.json({ version: 2 });
      },
      "GET /api/keys": () => Response.json({ bundle: v3Bundle, version: 3 }),
    },
    routes,
  );
}

function stubStaticKeysGetFetch(bundle: v.InferOutput<typeof keyBundleSchema>, version: number) {
  stubRoutedKeysFetch({
    "/api/keys": () => Response.json({ bundle, version }),
  });
}

it("does not dispatch POST /api/keys/fence when another context holds veylo-editor during an in-flight rotation", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const bundle = requireValue(await store.bundle());
  const vaultId = bundle.vaults[0].id;
  await lockVault();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

  const fenceServer = stubVersionedFenceFetch(bundle);

  // Context A legitimately holds veylo-editor, persists pendingRotation, and has POST /api/keys in flight.
  const external = holdExternalEditorLock();
  await external.acquired;
  try {
    await writePendingRotation(store, {
      operationId: "context-a-active-rotate",
      baseVersion: 1,
      vaultId,
      nextKeyVersion: 2,
      nextAccessKeyVersion: 2,
    });

    // Context B tries to unlock while Context A holds the lock -> must fail with EDITOR_LOCK_HELD_MESSAGE without fencing.
    await expect(openVault(recovery)).rejects.toThrow(EDITOR_LOCK_HELD_MESSAGE);
    expect(fenceServer.getFenceCalls()).toBe(0);

    // Context A's in-flight POST /api/keys succeeds cleanly with baseVersion=1 (no KEY_CONFLICT).
    const response = await fetch("/api/keys", {
      method: "POST",
      body: JSON.stringify({ baseVersion: 1, bundle }),
    });
    expect(response.status).toBe(200);
    expect(fenceServer.getServerVersion()).toBe(2);
  } finally {
    vi.unstubAllGlobals();
    external.release();
    await external.done;
  }
});

it("preserves pendingKeys V2 when a delayed GET /api/keys V1 completes after fence V2, and rejects same-version substitution", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const v1Bundle = requireValue(useVault.getState().bundle);
  const vaultId = v1Bundle.vaults[0].id;
  const item = createItem();
  item.title = "safe across delayed GET V1";
  await save(item);
  await lockVault();

  const { bundle: v2Bundle } = await rotateVaultWithNewAccessKey(v1Bundle, vaultId, recovery);
  await store.meta.put({ key: "userId", value: v1Bundle.id });
  await store.meta.put({ key: "keyVersion", value: 1 });
  await writePendingRotation(store, {
    operationId: "op-delayed-get",
    baseVersion: 1,
    vaultId,
    nextKeyVersion: 2,
    nextAccessKeyVersion: 2,
  });

  const delayedGetStarted = createDeferred();
  const delayedGetGate = createDeferred();
  stubDelayedKeysGetFetch(v1Bundle, delayedGetStarted, delayedGetGate);

  try {
    // 1. Start a normal GET /api/keys that will return stale V1 (version 1) late.
    const delayedGet = connectKeys();
    await delayedGetStarted.promise;

    // 2. Fence returns V2 (version 2), persists pendingKeys=V2, and clears pendingRotation.
    await connectKeys({ bundle: v2Bundle, version: 2 });
    expect((await store.meta.get("pendingKeys"))?.value).toStrictEqual({
      bundle: v2Bundle,
      version: 2,
    });
    expect(await readPendingRotation(store)).toBeUndefined();

    // 3. Delayed GET V1 now enters connectKeys transaction: MUST NOT delete pendingKeys V2.
    delayedGetGate.resolve();
    await delayedGet;
    expect((await store.meta.get("pendingKeys"))?.value).toStrictEqual({
      bundle: v2Bundle,
      version: 2,
    });
    expect(useVault.getState().pendingKeys).toStrictEqual({ bundle: v2Bundle, version: 2 });

    // 4. Same-version content mismatch (version 2 with different bundle) MUST be rejected.
    await expect(connectKeys({ bundle: v1Bundle, version: 2 })).rejects.toThrow(
      "鍵データの差し替えを検出しました",
    );

    // 5. Subsequent unlock converges directly to V2.
    await openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
    expect((await store.meta.get("keyVersion"))?.value).toBe(2);
    expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
      "safe across delayed GET V1",
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("blocks restoring a V1 backup into an account with unapplied V2 pendingKeys even when pendingRotation is cleared", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const v1Bundle = requireValue(useVault.getState().bundle);
  const vaultId = v1Bundle.vaults[0].id;
  const item = createItem();
  item.title = "v1 backup blocked by v2 pendingKeys";
  await save(item);
  const { text: exportedV1 } = await backup(recovery);
  await lockVault();

  const { bundle: v2Bundle } = await rotateVaultWithNewAccessKey(v1Bundle, vaultId, recovery);
  await store.meta.put({ key: "keyVersion", value: 1 });
  await store.meta.put({ key: "pendingKeys", value: { bundle: v2Bundle, version: 2 } });
  expect(await readPendingRotation(store)).toBeUndefined();

  await expect(restore(exportedV1, recovery)).rejects.toThrow(
    "クラウドの鍵で保管庫を解除してから復元してください",
  );
  expect(useVault.getState().phase).toBe("locked");
  expect(await isEditorLockAvailable()).toBe(true);
  expect((await store.meta.get("pendingKeys"))?.value).toStrictEqual({
    bundle: v2Bundle,
    version: 2,
  });
  expect((await store.bundle())?.vaults[0].keyVersion).toBe(1);
});

it("rejects a delayed rotate V2 response after connectKeys persisted a newer V3 pendingKeys, preserving V3 in IndexedDB", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const {
      recovery,
      store,
      bundle: v1Bundle,
      vaultId,
      confirmation,
      routes,
    } = await setupCloudRotateFixture();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const v2Temp = await rotateVaultWithNewAccessKey(v1Bundle, vaultId, recovery);
    const { bundle: v3Bundle } = await rotateVaultWithNewAccessKey(
      v2Temp.bundle,
      vaultId,
      recovery,
    );

    const postStarted = createDeferred();
    const delayedV2Response = createDeferred();
    stubDelayedV2WithV3GetFetch(v3Bundle, routes, postStarted, delayedV2Response);

    // 1. Start rotate (V1 -> V2); POST /api/keys is in flight with delayed response.
    const rotating = rotate(vaultId, recovery, confirmation).then(
      () => undefined,
      (error: unknown) => error,
    );
    await postStarted.promise;

    // 2. Another device commits V3, and normal connectKeys persists pendingKeys=V3 (clearing pendingRotation).
    await connectKeys();
    expect((await store.meta.get("pendingKeys"))?.value).toStrictEqual({
      bundle: v3Bundle,
      version: 3,
    });
    expect(await readPendingRotation(store)).toBeUndefined();

    // 3. Delayed V2 response arrives: rotate MUST fail and MUST NOT overwrite or delete V3 pendingKeys.
    delayedV2Response.resolve();
    expect(await rotating).toBeInstanceOf(Error);
    expect(useVault.getState().phase).toBe("locked");
    expect((await store.meta.get("pendingKeys"))?.value).toStrictEqual({
      bundle: v3Bundle,
      version: 3,
    });
    expect((await store.bundle())?.vaults[0].keyVersion).toBe(1);
    expect((await store.meta.get("keyVersion"))?.value).toBe(1);
    expect(await isEditorLockAvailable()).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

it("invalidates in-flight restore and openVault when connectKeys persists V2 pendingKeys before publish", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const v1Bundle = requireValue(useVault.getState().bundle);
  const vaultId = v1Bundle.vaults[0].id;
  const item = createItem();
  item.title = "toctou protected item";
  await save(item);
  const { text: exportedV1 } = await backup(recovery);
  await lockVault();

  const { bundle: v2Bundle } = await rotateVaultWithNewAccessKey(v1Bundle, vaultId, recovery);
  await store.meta.put({ key: "userId", value: v1Bundle.id });
  await store.meta.put({ key: "keyVersion", value: 1 });
  stubStaticKeysGetFetch(v2Bundle, 2);

  try {
    // 1. Pause restore right inside its IndexedDB write, then complete connectKeys V2 concurrently.
    const writeStarted = createDeferred();
    const writeGate = createDeferred();
    const originalGet = store.items.get.bind(store.items);
    vi.spyOn(store.items, "get").mockImplementationOnce((key) =>
      originalGet(key).then(async (result) => {
        writeStarted.resolve();
        await writeGate.promise;
        return result;
      }),
    );

    const restoring = restore(exportedV1, recovery).then(
      () => undefined,
      (error: unknown) => error,
    );
    await writeStarted.promise;
    const syncingDuringRestore = connectKeys();
    writeGate.resolve();
    expect(await restoring).toBeInstanceOf(Error);
    await syncingDuringRestore;
    expect(useVault.getState().phase).toBe("locked");
    expect((await store.meta.get("pendingKeys"))?.value).toStrictEqual({
      bundle: v2Bundle,
      version: 2,
    });
    expect(await isEditorLockAvailable()).toBe(true);

    // 2. Clear pendingKeys, then pause openVault before activation commit and complete connectKeys V2.
    await store.meta.delete("pendingKeys");
    useVault.setState({ pendingKeys: undefined });
    const decryptStarted = createDeferred();
    const decryptGate = createDeferred();
    const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
      decryptStarted.resolve();
      await decryptGate.promise;
      return originalDecrypt(...args);
    });

    const opening = openVault(recovery).then(
      () => undefined,
      (error: unknown) => error,
    );
    await decryptStarted.promise;
    await connectKeys();
    decryptGate.resolve();

    expect(await opening).toBeInstanceOf(Error);
    expect(useVault.getState().phase).toBe("locked");
    expect((await store.meta.get("pendingKeys"))?.value).toStrictEqual({
      bundle: v2Bundle,
      version: 2,
    });
    expect(await isEditorLockAvailable()).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});
