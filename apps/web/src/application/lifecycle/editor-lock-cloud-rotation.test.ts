import * as v from "valibot";
import { assert, expect, it, vi } from "vite-plus/test";
import {
  PENDING_ROTATION_UNVERIFIED_MESSAGE,
  readPendingRotation,
  writePendingRotation,
} from "@/application/lifecycle/pending-rotation.client";
import {
  activeStore,
  backup,
  closeAccountStore,
  connectKeys,
  createLocalVault,
  generateRecoveryKey,
  initialize,
  lockVault,
  openVault,
  restore,
  rotate,
  save,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import { keyBundleSchema, requireValue } from "../../../../../packages/shared/src/index";
import {
  setupVirtualPasskey,
  createDeferred,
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

function parseBody<T>(body: BodyInit | null | undefined, schema: v.GenericSchema<unknown, T>): T {
  return v.parse(schema, JSON.parse(typeof body === "string" ? body : "{}"));
}

function abortOnSignal(signal?: AbortSignal | null) {
  return new Promise<Response>((_, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
      once: true,
    });
  });
}

function stubAbortingKeysPostFetch(
  routes: Map<string, () => Response>,
  originalFetch: typeof fetch,
  uploadStarted: ReturnType<typeof createDeferred>,
  onSignal: (signal: AbortSignal | undefined) => void,
) {
  stubRoutedKeysFetch(
    {
      "POST /api/keys": (_path, init) => {
        onSignal(init?.signal ?? undefined);
        uploadStarted.resolve();
        return abortOnSignal(init?.signal);
      },
    },
    routes,
    originalFetch,
  );
}

function stubCommitThenAbortKeysFetch(
  bundle: v.InferOutput<typeof keyBundleSchema>,
  routes: Map<string, () => Response>,
  uploadCommitted: ReturnType<typeof createDeferred>,
) {
  let serverState = { bundle, version: 1 };
  stubRoutedKeysFetch(
    {
      "POST /api/keys": (_path, init) => {
        const parsed = parseBody(init?.body, v.object({ bundle: keyBundleSchema }));
        serverState = { bundle: parsed.bundle, version: 2 };
        uploadCommitted.resolve();
        return abortOnSignal(init?.signal);
      },
      "GET /api/keys": () => Response.json(serverState),
      "/api/keys/fence": () => Response.json(serverState),
    },
    routes,
  );
}

function stubCommitThenDropKeysFetch(
  bundle: v.InferOutput<typeof keyBundleSchema>,
  routes: Map<string, () => Response>,
) {
  let serverState = { bundle, version: 1 };
  stubRoutedKeysFetch(
    {
      "/api/workspaces/recovery": () => Response.json([]),
      "POST /api/keys": (_path, init) => {
        const parsed = parseBody(init?.body, v.object({ bundle: keyBundleSchema }));
        serverState = { bundle: parsed.bundle, version: 2 };
        throw new TypeError("Failed to fetch");
      },
      "GET /api/keys": () => Response.json(serverState),
      "/api/keys/fence": () => Response.json(serverState),
    },
    routes,
  );
}

function stubFenceRaceKeysFetch(
  bundle: v.InferOutput<typeof keyBundleSchema>,
  routes: Map<string, () => Response>,
  postDispatched: ReturnType<typeof createDeferred>,
) {
  let serverState = { bundle, version: 1 };
  let pendingServerCommit: (() => void) | undefined;
  stubRoutedKeysFetch(
    {
      "POST /api/keys": (_path, init) => {
        const parsed = parseBody(init?.body, v.object({ bundle: keyBundleSchema }));
        pendingServerCommit = () => {
          if (serverState.version === 1) serverState = { bundle: parsed.bundle, version: 2 };
        };
        postDispatched.resolve();
        return abortOnSignal(init?.signal);
      },
      "/api/keys/fence": (_path, init) => {
        const parsed = parseBody(init?.body, v.object({ baseVersion: v.number() }));
        if (serverState.version === parsed.baseVersion) {
          serverState = { bundle: serverState.bundle, version: serverState.version + 1 };
        }
        return Response.json(serverState);
      },
      "GET /api/keys": () => Response.json(serverState),
    },
    routes,
  );
  return {
    runPendingCommit: () => {
      pendingServerCommit?.();
    },
  };
}

function stubDelayed403KeysPostFetch(
  routes: Map<string, () => Response>,
  postDispatched: ReturnType<typeof createDeferred>,
  delayedReject: ReturnType<typeof createDeferred>,
) {
  stubRoutedKeysFetch(
    {
      "POST /api/keys": async () => {
        postDispatched.resolve();
        await delayedReject.promise;
        return Response.json({ error: "REAUTH_REQUIRED" }, { status: 403 });
      },
    },
    routes,
  );
}

it("aborts an in-flight POST /api/keys during rotate when lockVault runs and keeps a subsequent unlock intact", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const recovery = generateRecoveryKey();
    await createLocalVault(recovery);
    const store = requireValue(activeStore());
    const bundle = requireValue(useVault.getState().bundle);
    const vaultId = bundle.vaults[0].id;
    const item = createItem();
    item.title = "safe across aborted cloud rotate";
    await save(item);

    // Configure cloud session + device identity so rotate takes the synced uploadSyncedRotation path.
    const { commitDeviceIdentity } = await import("@/application/devices/device-identity.client");
    const { generateDeviceKeyPair } = await import("@veylo/crypto");
    const devicePair = await generateDeviceKeyPair(crypto.randomUUID());
    await commitDeviceIdentity(store, devicePair);
    await store.meta.put({ key: "userId", value: bundle.id });
    await store.meta.put({ key: "keyVersion", value: 1 });
    useVault.setState({
      accountKind: "cloud",
      session: {
        userId: bundle.id,
        deviceId: devicePair.deviceId,
        approved: true,
      },
    });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const uploadStarted = createDeferred();
    let capturedSignal: AbortSignal | undefined;
    const originalFetch = globalThis.fetch;
    const routes = new Map<string, () => Response>([
      [
        "/api/me",
        () =>
          Response.json({
            userId: bundle.id,
            deviceId: devicePair.deviceId,
            approved: true,
            deviceKeyEnrolled: true,
            hasGrant: true,
            hasRecoveryKey: true,
          }),
      ],
      [
        "/api/auth/reauth/options",
        () => Response.json({ challenge: "test-challenge", deviceId: devicePair.deviceId }),
      ],
      ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
      [
        "/api/devices",
        () =>
          Response.json([
            {
              id: devicePair.deviceId,
              name: "This Device",
              status: "approved",
              signPublicKey: devicePair.signPublicKey,
              encryptPublicKey: devicePair.encryptPublicKey,
              keyFingerprint: devicePair.fingerprint,
              createdAt: Date.now(),
              lastSeenAt: Date.now(),
            },
          ]),
      ],
      ["/api/keys", () => Response.json({ bundle, version: 1 })],
      ["/api/keys/fence", () => Response.json({ bundle, version: 2 })],
    ]);
    stubAbortingKeysPostFetch(routes, originalFetch, uploadStarted, (sig) => {
      capturedSignal = sig;
    });

    const confirmation = {
      userId: bundle.id,
      deviceId: devicePair.deviceId,
      recipients: [{ id: devicePair.deviceId, keyFingerprint: devicePair.fingerprint }],
    };
    const rotating = rotate(vaultId, recovery, confirmation).then(
      () => undefined,
      (error: unknown) => error,
    );
    await uploadStarted.promise;

    // lockVault must abort POST /api/keys via AbortSignal without hanging, and release veylo-editor.
    await lockVault(false, false);
    expect(capturedSignal?.aborted).toBe(true);
    expect(await rotating).toBeInstanceOf(Error);
    expect(await isEditorLockAvailable()).toBe(true);

    // Re-opening after the aborted rotation keeps the vault intact at keyVersion 1.
    await openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(requireValue(useVault.getState().bundle).vaults[0].keyVersion).toBe(1);
    expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
      "safe across aborted cloud rotate",
    );
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

it("reconciles to server V2 before editing when server commits POST /api/keys right before lockVault aborts fetch", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const { recovery, store, bundle, vaultId, item, confirmation, routes } =
      await setupCloudRotateFixture();
    let online = true;
    vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);

    const uploadCommitted = createDeferred();
    stubCommitThenAbortKeysFetch(bundle, routes, uploadCommitted);

    const rotating = rotate(vaultId, recovery, confirmation).then(
      () => undefined,
      (error: unknown) => error,
    );
    await uploadCommitted.promise;

    await lockVault();
    expect(await rotating).toBeInstanceOf(Error);
    expect(await isEditorLockAvailable()).toBe(true);
    expect(await readPendingRotation(store)).toMatchObject({
      baseVersion: 1,
      vaultId,
      nextKeyVersion: 2,
    });

    // Offline unlock must refuse stale V1 editing while rotation outcome is unverified.
    online = false;
    await expect(openVault(recovery)).rejects.toThrow(PENDING_ROTATION_UNVERIFIED_MESSAGE);
    expect(useVault.getState().phase).toBe("locked");
    expect(await isEditorLockAvailable()).toBe(true);

    // Online unlock reconciles via GET /api/keys and converges directly to V2 before editing.
    online = true;
    await openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
    expect((await store.meta.get("keyVersion"))?.value).toBe(2);
    expect(await readPendingRotation(store)).toBeUndefined();
    expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
      "reconciled across uncertain rotation",
    );
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

it("persists pendingRotation across response loss, offline mode, and restart, then converges to V2 when back online", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const { recovery, store, bundle, vaultId, item, confirmation, routes } =
      await setupCloudRotateFixture();
    const nextRecoveryKey = generateRecoveryKey();
    let online = true;
    vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);

    stubCommitThenDropKeysFetch(bundle, routes);

    await expect(
      rotate(vaultId, { recoveryKey: recovery, nextRecoveryKey }, confirmation),
    ).rejects.toThrow("Failed to fetch");
    expect(await isEditorLockAvailable()).toBe(true);
    expect(await readPendingRotation(store)).toMatchObject({ baseVersion: 1, nextKeyVersion: 2 });

    // Simulate full browser restart while offline.
    online = false;
    closeAccountStore();
    useVault.reset();
    await initialize();
    expect(useVault.getState().phase).toBe("locked");
    await expect(openVault(recovery)).rejects.toThrow(PENDING_ROTATION_UNVERIFIED_MESSAGE);
    expect(useVault.getState().phase).toBe("locked");

    // Return online and unlock: reconciles via GET /api/keys and opens directly in V2.
    online = true;
    await expect(openVault(recovery)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
    await openVault(nextRecoveryKey);
    const reopenedStore = requireValue(activeStore());
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
    expect((await reopenedStore.meta.get("keyVersion"))?.value).toBe(2);
    expect(await readPendingRotation(reopenedStore)).toBeUndefined();
    expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
      "reconciled across uncertain rotation",
    );
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

it("does not clear pendingRotation on non-terminal GET /api/keys V1 while POST is still in flight, then converges to V2 via fence", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const { recovery, store, bundle, vaultId, confirmation, routes } =
      await setupCloudRotateFixture();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const postDispatched = createDeferred();
    const { runPendingCommit } = stubFenceRaceKeysFetch(bundle, routes, postDispatched);
    const pendingServerCommit = runPendingCommit;

    const rotating = rotate(vaultId, recovery, confirmation).then(
      () => undefined,
      (error: unknown) => error,
    );
    await postDispatched.promise;
    await lockVault();
    expect(await rotating).toBeInstanceOf(Error);

    // Normal sync GET /api/keys returns V1 (version === baseVersion === 1) while POST is still in flight.
    // This is NOT terminal and MUST NOT clear pendingRotation.
    await connectKeys();
    expect(await readPendingRotation(store)).toMatchObject({ baseVersion: 1, nextKeyVersion: 2 });

    // Now the in-flight POST commits V2 on the server AFTER the stale GET V1.
    pendingServerCommit();

    // Next unlock fences via POST /api/keys/fence and converges directly to V2 before any edit.
    await openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
    expect((await store.meta.get("keyVersion"))?.value).toBe(2);
    expect(await readPendingRotation(store)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

it("blocks offline restore and blocks concurrent unlock when another context leaves pendingRotation during decryption", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const bundle = requireValue(useVault.getState().bundle);
  const vaultId = bundle.vaults[0].id;
  const item = createItem();
  item.title = "v1 item before uncertain rotation";
  await save(item);
  const { text: exported } = await backup(recovery);
  await lockVault();

  // 1. Offline restore into an account with pendingRotation MUST be rejected after acquiring veylo-editor.
  await writePendingRotation(store, {
    operationId: "op-offline-restore",
    baseVersion: 1,
    vaultId,
    nextKeyVersion: 2,
    nextAccessKeyVersion: 2,
  });
  await expect(restore(exported, recovery)).rejects.toThrow(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  expect(useVault.getState().phase).toBe("locked");
  expect(await isEditorLockAvailable()).toBe(true);
  expect((await readPendingRotation(store))?.operationId).toBe("op-offline-restore");

  // Clear marker, then test concurrent openVault where another context writes pendingRotation during decryption.
  await store.meta.delete("pendingRotation");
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

  // Another context dispatches & aborts a rotation while openVault is decrypting, leaving pendingRotation.
  await writePendingRotation(store, {
    operationId: "op-during-decrypt",
    baseVersion: 1,
    vaultId,
    nextKeyVersion: 2,
    nextAccessKeyVersion: 2,
  });
  decryptGate.resolve();

  const openError = await opening;
  assert(openError instanceof Error);
  expect(openError.message).toContain(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  expect(useVault.getState().phase).toBe("locked");
  expect(await isEditorLockAvailable()).toBe(true);
  expect((await readPendingRotation(store))?.operationId).toBe("op-during-decrypt");
});

it("prevents a delayed 4xx from a canceled rotate from deleting a newer operation's pendingRotation marker", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const { recovery, store, bundle, vaultId, confirmation, routes } =
      await setupCloudRotateFixture();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const postDispatched = createDeferred();
    const delayedReject = createDeferred();
    stubDelayed403KeysPostFetch(routes, postDispatched, delayedReject);

    const oldRotate = rotate(vaultId, recovery, confirmation).then(
      () => undefined,
      (error: unknown) => error,
    );
    await postDispatched.promise;
    const oldMarker = requireValue(await readPendingRotation(store));

    // Cancel old rotate via lockVault, then a newer rotation writes a distinct operationId marker.
    await lockVault();
    await writePendingRotation(store, {
      operationId: "newer-operation-id",
      baseVersion: 2,
      vaultId,
      nextKeyVersion: 3,
      nextAccessKeyVersion: 3,
    });
    expect(oldMarker.operationId).not.toBe("newer-operation-id");

    // Now the old canceled POST /api/keys receives a delayed 403 response.
    delayedReject.resolve();
    expect(await oldRotate).toBeInstanceOf(Error);

    // The newer operation's marker MUST remain intact.
    expect(await readPendingRotation(store)).toMatchObject({
      operationId: "newer-operation-id",
      baseVersion: 2,
    });
    expect(bundle.vaults[0].keyVersion).toBe(1);
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});
