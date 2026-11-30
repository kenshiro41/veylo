import * as v from "valibot";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { passkey } from "@/application/account/passkey-mock";
vi.mock("@simplewebauthn/browser", async () => {
  const mock = await import("@/application/account/passkey-mock");
  return {
    startRegistration: mock.passkey.registration,
    startAuthentication: mock.passkey.authentication,
  };
});
import { assertKeyCommitAllowed, readKeyState } from "@/application/account/key-state.client";
import { commitDeviceIdentity } from "@/application/devices/device-identity.client";
import { EDITOR_LOCK_HELD_MESSAGE } from "@/application/lifecycle/editor-lock.client";
import {
  activeStore,
  addPasskey,
  closeAccountStore,
  closeLocalAccount,
  connectKeys,
  createLocalVault,
  generateRecoveryKey,
  lockVault,
  migrateToPasskey,
  openAccountStore,
  openVault,
  rotate,
  rotationRecipients,
  save,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import {
  generateDeviceKeyPair,
  rotateVaultWithNewAccessKey,
  setupVault,
} from "../../../../../packages/crypto/src/index";
import {
  type KeyBundle,
  type KeyResponse,
  keyBundleSchema,
  requireValue,
} from "../../../../../packages/shared/src/index";
import {
  createAccountStore,
  deleteAllAccountStores,
  registerAccount,
} from "../../../../../packages/storage/src/index";
import { VirtualPasskeyAuthenticator } from "../../../../../tests/fixtures/local-passkey";

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setupVirtualPasskey() {
  const authenticator = new VirtualPasskeyAuthenticator();
  passkey.registration.mockImplementation(
    (input: Parameters<typeof authenticator.registerInput>[0]) =>
      authenticator.registerInput(input),
  );
  passkey.authentication.mockImplementation(
    (input: Parameters<typeof authenticator.authenticateInput>[0]) =>
      authenticator.authenticateInput(input),
  );
  return {
    authenticator,
    reset: () => {
      passkey.registration.mockReset();
      passkey.authentication.mockReset();
    },
  };
}

function parseJsonBody(body: RequestInit["body"]): unknown {
  return JSON.parse(typeof body === "string" ? body : "{}");
}

async function isEditorLockAvailable() {
  let available = false;
  await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
    available = Boolean(lock);
  });
  return available;
}

interface PeerVaultApi {
  connectRemoteKeys: (accountId: string, remote: KeyResponse) => Promise<void>;
  cleanup: () => Promise<void>;
}

async function createPeerFrame(loadVaultApp = false): Promise<{
  win: Window;
  peerVault?: PeerVaultApi;
  destroy: () => void;
}> {
  const frame = document.createElement("iframe");
  if (!loadVaultApp) {
    frame.src = "about:blank";
    document.body.appendChild(frame);
    return {
      win: requireValue(frame.contentWindow),
      destroy: () => frame.remove(),
    };
  }
  const ready = createDeferred();
  let peerVault: PeerVaultApi | undefined;
  let loadError: unknown;
  const token = `veyloPeer_${crypto.randomUUID().replaceAll("-", "")}`;
  Reflect.set(window, token, (api: PeerVaultApi | null, error?: unknown) => {
    if (error) loadError = error;
    else if (api) peerVault = api;
    ready.resolve();
  });
  frame.srcdoc = `<!doctype html><html><body><script type="module">
    try {
      const mod = await import("/apps/web/src/application/vault.client.ts");
      window.parent[${JSON.stringify(token)}]({
        connectRemoteKeys: async (accountId, remote) => {
          await mod.openAccountStore(accountId);
          await mod.connectKeys(remote);
        },
        cleanup: async () => {
          await mod.lockVault(false, false);
          mod.closeAccountStore();
        },
      });
    } catch (error) {
      window.parent[${JSON.stringify(token)}](null, error);
    }
  </script></body></html>`;
  document.body.appendChild(frame);
  await ready.promise;
  Reflect.deleteProperty(window, token);
  if (loadError) {
    frame.remove();
    throw loadError instanceof Error ? loadError : new Error("peer iframe load failed");
  }
  return {
    win: requireValue(frame.contentWindow),
    peerVault: requireValue(peerVault),
    destroy: () => frame.remove(),
  };
}

async function createOpenedCloudVault() {
  const created = await setupVault(generateRecoveryKey());
  created.vakBytes.fill(0);
  const store = await openAccountStore(created.bundle.id);
  registerAccount(created.bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: created.bundle });
  await store.meta.put({ key: "userId", value: created.bundle.id });
  await store.meta.put({ key: "keyVersion", value: 1 });
  useVault.reset({
    phase: "locked",
    bundle: created.bundle,
    accountId: created.bundle.id,
    accountKind: "cloud",
    session: {
      userId: created.bundle.id,
      deviceId: crypto.randomUUID(),
      approved: true,
    },
  });
  await openVault(created.recoveryKey);
  return {
    recoveryKey: created.recoveryKey,
    bundleV1: created.bundle,
    vaultId: created.bundle.vaults[0].id,
    accountId: created.bundle.id,
    store,
  };
}

function stubCloudRotateFetch(
  bundleV1: KeyBundle,
  devicePair: Awaited<ReturnType<typeof generateDeviceKeyPair>>,
) {
  let serverBundle = bundleV1;
  let serverVersion = 1;
  let pushedCount = 0;
  const pushedEvents: { cursor: number; mutationId: string; item: unknown; version: number }[] = [];
  const originalFetch = globalThis.fetch;
  const pushBodySchema = v.object({
    id: v.string(),
    baseVersion: v.number(),
    item: v.unknown(),
  });
  const keyUpdateBodySchema = v.object({ bundle: keyBundleSchema });
  const routes = new Map<string, (init: RequestInit | undefined, url: URL) => Response>([
    [
      "POST /api/auth/reauth/options",
      () => Response.json({ challenge: "c", deviceId: devicePair.deviceId }),
    ],
    ["POST /api/auth/reauth/verify", () => Response.json({ ok: true })],
    [
      "GET /api/devices",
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
    [
      "POST /api/keys",
      (init) => {
        serverBundle = v.parse(keyUpdateBodySchema, parseJsonBody(init?.body)).bundle;
        serverVersion++;
        return Response.json({ version: serverVersion });
      },
    ],
    ["GET /api/keys", () => Response.json({ bundle: serverBundle, version: serverVersion })],
    ["GET /api/workspaces", () => Response.json([])],
    [
      "GET /api/sync",
      (_init, url) => {
        const after = Number(url.searchParams.get("cursor") ?? 0);
        return Response.json({
          events: pushedEvents.filter((event) => event.cursor > after),
          cursor: pushedCount,
          more: false,
        });
      },
    ],
    [
      "POST /api/sync",
      (init) => {
        pushedCount++;
        const body = v.parse(pushBodySchema, parseJsonBody(init?.body));
        const event = {
          cursor: pushedCount,
          mutationId: body.id,
          item: body.item,
          version: body.baseVersion + 1,
        };
        pushedEvents.push(event);
        return Response.json(event);
      },
    ],
  ]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        location.origin,
      );
      const handler = routes.get(`${init?.method ?? "GET"} ${url.pathname}`);
      return handler ? handler(init, url) : originalFetch(input, init);
    }),
  );
  return { getPushedCount: () => pushedCount };
}

afterEach(async () => {
  await lockVault(false, false);
  closeAccountStore();
  await deleteAllAccountStores();
  localStorage.clear();
  useVault.reset();
  vi.restoreAllMocks();
});

it("keeps a normal cloud rotate open through post-commit syncNow without self-invalidation and persists V2", async () => {
  const { reset } = setupVirtualPasskey();
  try {
    const recovery = generateRecoveryKey();
    await createLocalVault(recovery);
    const store = requireValue(activeStore());
    const bundleV1 = requireValue(useVault.getState().bundle);
    const vaultId = bundleV1.vaults[0].id;
    const item = createItem();
    item.title = "synced before cloud rotate";
    await save(item);

    const devicePair = await generateDeviceKeyPair(crypto.randomUUID());
    await commitDeviceIdentity(store, devicePair);
    await store.meta.put({ key: "userId", value: bundleV1.id });
    await store.meta.put({ key: "keyVersion", value: 1 });
    useVault.setState({
      accountKind: "cloud",
      session: {
        userId: bundleV1.id,
        deviceId: devicePair.deviceId,
        approved: true,
        hasRecoveryKey: true,
      },
    });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const { getPushedCount } = stubCloudRotateFetch(bundleV1, devicePair);
    const recipients = await rotationRecipients();
    await rotate(vaultId, recovery, recipients);

    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().pendingKeys).toBeUndefined();
    expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
    expect((await readKeyState(store)).keyVersion).toBe(2);
    expect(getPushedCount()).toBeGreaterThan(0);
    expect(await isEditorLockAvailable()).toBe(false);

    const postRotateItem = createItem();
    postRotateItem.title = "created after V2 rotate";
    await save(postRotateItem);
    expect(useVault.getState().items.some((entry) => entry.id === postRotateItem.id)).toBe(true);
  } finally {
    reset();
  }
});

it("maintains monotonic UI publication when V3 finishes while V2 is waiting on delayed lockVault teardown", async () => {
  const { recoveryKey, bundleV1, vaultId, store } = await createOpenedCloudVault();
  const rotatedV2 = await rotateVaultWithNewAccessKey(bundleV1, vaultId, recoveryKey);
  rotatedV2.vakBytes.fill(0);
  const rotatedV3 = await rotateVaultWithNewAccessKey(rotatedV2.bundle, vaultId, recoveryKey);
  rotatedV3.vakBytes.fill(0);

  const writeStarted = createDeferred();
  const writeGate = createDeferred();
  const realSave = store.save.bind(store);
  vi.spyOn(store, "save").mockImplementationOnce(async (item) => {
    writeStarted.resolve();
    await writeGate.promise;
    return realSave(item);
  });

  const item = createItem();
  item.title = "in-flight save during key updates";
  const pendingSave = save(item);
  await writeStarted.promise;

  const v2Connect = connectKeys({ bundle: rotatedV2.bundle, version: 2 });
  await expect.poll(async () => (await readKeyState(store)).pendingKeys?.version).toBe(2);

  const v3Connect = connectKeys({ bundle: rotatedV3.bundle, version: 3 });
  await expect.poll(async () => (await readKeyState(store)).pendingKeys?.version).toBe(3);

  writeGate.resolve();
  await Promise.all([pendingSave, v2Connect, v3Connect]);

  expect(useVault.getState().phase).toBe("locked");
  expect(useVault.getState().pendingKeys?.version).toBe(3);
  expect((await readKeyState(store)).pendingKeys?.version).toBe(3);
  expect(await isEditorLockAvailable()).toBe(true);
});

it("invalidates an open V1 page from an independent app iframe executing connectKeys and keeps a legitimate V2 unlock intact on duplicate V2", async () => {
  const { recoveryKey, bundleV1, vaultId, accountId, store } = await createOpenedCloudVault();
  const item = createItem();
  item.title = "persisted before independent peer connectKeys";
  await save(item);

  const rotatedV2 = await rotateVaultWithNewAccessKey(bundleV1, vaultId, recoveryKey);
  rotatedV2.vakBytes.fill(0);

  const peer = await createPeerFrame(true);
  try {
    await requireValue(peer.peerVault).connectRemoteKeys(accountId, {
      bundle: rotatedV2.bundle,
      version: 2,
    });

    await expect
      .poll(() => ({
        phase: useVault.getState().phase,
        pendingVersion: useVault.getState().pendingKeys?.version,
      }))
      .toEqual({ phase: "locked", pendingVersion: 2 });
    expect(await isEditorLockAvailable()).toBe(true);

    const readStarted = createDeferred();
    const readGate = createDeferred();
    const realItemsByVault = store.itemsByVault.bind(store);
    vi.spyOn(store, "itemsByVault").mockImplementationOnce(async (id) => {
      readStarted.resolve();
      await readGate.promise;
      return realItemsByVault(id);
    });

    const unlocking = openVault(recoveryKey);
    await readStarted.promise;

    await requireValue(peer.peerVault).connectRemoteKeys(accountId, {
      bundle: rotatedV2.bundle,
      version: 2,
    });
    readGate.resolve();
    await unlocking;

    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().pendingKeys).toBeUndefined();
    expect((await readKeyState(store)).keyVersion).toBe(2);
    expect(useVault.getState().items.some((entry) => entry.id === item.id)).toBe(true);
  } finally {
    await peer.peerVault?.cleanup().catch(() => {});
    peer.destroy();
  }
});

it("invalidates an open V1 tab on a stale GET V1 response when another context already wrote V2 pendingKeys without broadcast", async () => {
  const { recoveryKey, bundleV1, vaultId, accountId, store } = await createOpenedCloudVault();
  const rotatedV2 = await rotateVaultWithNewAccessKey(bundleV1, vaultId, recoveryKey);
  rotatedV2.vakBytes.fill(0);

  const peerStore = createAccountStore(accountId);
  await peerStore.open();
  try {
    await peerStore.meta.put({
      key: "pendingKeys",
      value: { bundle: rotatedV2.bundle, version: 2 },
    });
  } finally {
    peerStore.close();
  }

  await connectKeys({ bundle: bundleV1, version: 1 });

  expect(useVault.getState().phase).toBe("locked");
  expect(useVault.getState().pendingKeys?.version).toBe(2);
  expect((await readKeyState(store)).pendingKeys?.version).toBe(2);
  expect(await isEditorLockAvailable()).toBe(true);
});

it("enforces direct key commit monotonicity against newer V3 pendingKeys even without lockGeneration change", async () => {
  const { recoveryKey, bundleV1, vaultId, store } = await createOpenedCloudVault();
  const rotatedV2 = await rotateVaultWithNewAccessKey(bundleV1, vaultId, recoveryKey);
  rotatedV2.vakBytes.fill(0);
  const rotatedV3 = await rotateVaultWithNewAccessKey(rotatedV2.bundle, vaultId, recoveryKey);
  rotatedV3.vakBytes.fill(0);

  await store.meta.put({
    key: "pendingKeys",
    value: { bundle: rotatedV3.bundle, version: 3 },
  });

  await expect(
    store.transaction("rw", store.meta, () =>
      assertKeyCommitAllowed({
        store,
        bundle: rotatedV2.bundle,
        version: 2,
        verified: undefined,
      }),
    ),
  ).rejects.toThrow("別の端末で鍵が更新されました");

  const forgedV3 = await rotateVaultWithNewAccessKey(rotatedV2.bundle, vaultId, recoveryKey);
  forgedV3.vakBytes.fill(0);
  await expect(
    store.transaction("rw", store.meta, () =>
      assertKeyCommitAllowed({
        store,
        bundle: forgedV3.bundle,
        version: 3,
        verified: undefined,
      }),
    ),
  ).rejects.toThrow("鍵データの差し替えを検出しました");

  const snapshot = await readKeyState(store);
  expect(snapshot.keyVersion).toBe(1);
  expect(snapshot.pendingKeys?.version).toBe(3);
  expect(JSON.stringify(snapshot.pendingKeys?.bundle)).toBe(JSON.stringify(rotatedV3.bundle));
});

it("prevents a canceled local passkey addition from resurrecting sealedVak or overwriting a newly switched account", async () => {
  const { authenticator, reset } = setupVirtualPasskey();
  try {
    const recoveryA = generateRecoveryKey();
    await createLocalVault(recoveryA);
    const accountAId = requireValue(useVault.getState().accountId);
    const bundleABefore = JSON.stringify(useVault.getState().bundle);

    const regStarted = createDeferred();
    const regGate = createDeferred();
    passkey.registration.mockImplementationOnce(
      async (input: Parameters<typeof authenticator.registerInput>[0]) => {
        regStarted.resolve();
        await regGate.promise;
        return authenticator.registerInput(input);
      },
    );

    const adding = addPasskey(recoveryA, "Late Spare").then(
      () => undefined,
      (error: unknown) => error,
    );
    await regStarted.promise;

    await closeLocalAccount();
    const recoveryB = generateRecoveryKey();
    await createLocalVault(recoveryB);
    const accountBId = requireValue(useVault.getState().accountId);
    const bundleBJson = JSON.stringify(useVault.getState().bundle);

    regGate.resolve();
    expect(await adding).toBeInstanceOf(Error);

    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().accountId).toBe(accountBId);
    expect(JSON.stringify(useVault.getState().bundle)).toBe(bundleBJson);

    const storeA = createAccountStore(accountAId);
    await storeA.open();
    try {
      expect(JSON.stringify(await storeA.bundle())).toBe(bundleABefore);
    } finally {
      storeA.close();
    }
  } finally {
    reset();
  }
});

it("enforces cross-context Web Lock exclusion with an independent iframe and recovers automatically on abnormal context termination", async () => {
  const { recoveryKey, store } = await createOpenedCloudVault();
  const item = createItem();
  item.title = "preserved across cross-context crash recovery";
  await save(item);
  await lockVault(false, false);

  const peer = await createPeerFrame(false);
  const peerHeld = createDeferred();
  try {
    const peerLocks = peer.win.navigator.locks;
    peerLocks
      .request("veylo-editor", () => {
        peerHeld.resolve();
        return new Promise<void>(() => {
          // Intentionally never resolve: simulates an active tab that later terminates abruptly.
        });
      })
      .catch(() => {});
    await peerHeld.promise;

    await expect(openVault(recoveryKey)).rejects.toThrow(EDITOR_LOCK_HELD_MESSAGE);
    expect(useVault.getState().phase).toBe("locked");
    expect((await store.items.get(item.id))?.id).toBe(item.id);
    expect(await isEditorLockAvailable()).toBe(false);

    peer.destroy();

    await expect.poll(() => isEditorLockAvailable()).toBe(true);
    await openVault(recoveryKey);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().items.some((entry) => entry.id === item.id)).toBe(true);
    expect(activeStore()).toBe(store);
  } finally {
    peer.destroy();
  }
});

it("does not resurrect sealedVak when lockVault completes while migrateToPasskey POST /api/keys is in flight", async () => {
  const { authenticator, reset } = setupVirtualPasskey();
  try {
    const { recoveryKey: recovery, bundleV1, store } = await createOpenedCloudVault();
    const devicePair = await generateDeviceKeyPair(crypto.randomUUID());
    await commitDeviceIdentity(store, devicePair);
    useVault.setState({
      session: {
        userId: bundleV1.id,
        deviceId: devicePair.deviceId,
        approved: true,
        hasRecoveryKey: true,
      },
    });
    await authenticator.registerInput({
      optionsJSON: {
        challenge: "c-setup",
        rp: { name: "Veylo", id: location.hostname },
        user: { id: bundleV1.id, name: "user", displayName: "User" },
        pubKeyCredParams: [{ alg: -7, type: "public-key" }],
      },
    });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const postStarted = createDeferred();
    const postGate = createDeferred();
    const originalFetch = globalThis.fetch;
    const routes = new Map<string, () => Promise<Response> | Response>([
      [
        "POST /api/auth/reauth/options",
        () => Response.json({ challenge: "c", deviceId: devicePair.deviceId }),
      ],
      ["POST /api/auth/reauth/verify", () => Response.json({ ok: true })],
      [
        "POST /api/keys",
        async () => {
          postStarted.resolve();
          await postGate.promise;
          return Response.json({ version: 2 });
        },
      ],
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          location.origin,
        );
        const handler = routes.get(`${init?.method ?? "GET"} ${url.pathname}`);
        return handler ? handler() : originalFetch(input, init);
      }),
    );

    const migrating = migrateToPasskey(recovery);
    await postStarted.promise;

    // Lock the vault while POST /api/keys is still in flight.
    await lockVault(false, false);
    expect(useVault.getState().phase).toBe("locked");

    // Let POST /api/keys resolve after lock: DB persists V2, but locked runtime must NOT resurrect sealedVak.
    postGate.resolve();
    await migrating;

    expect(useVault.getState().phase).toBe("locked");
    expect((await readKeyState(store)).keyVersion).toBe(2);
    // Attempting addPasskey without a recovery key proves sealedVak was NOT resurrected into the locked runtime.
    await expect(addPasskey(undefined, "Should Need Recovery")).rejects.toThrow(
      "復旧キーを入力してください",
    );
  } finally {
    reset();
  }
});

it("keeps rotate alive on same-version V2 connectKeys during delayed reencryptVaultItems, and invalidates on newer V3", async () => {
  const { reset } = setupVirtualPasskey();
  try {
    const recovery = generateRecoveryKey();
    await createLocalVault(recovery);
    const store = requireValue(activeStore());
    const bundleV1 = requireValue(useVault.getState().bundle);
    const vaultId = bundleV1.vaults[0].id;
    const item = createItem();
    item.title = "reencrypted during rotate";
    await save(item);

    const devicePair = await generateDeviceKeyPair(crypto.randomUUID());
    await commitDeviceIdentity(store, devicePair);
    await store.meta.put({ key: "userId", value: bundleV1.id });
    await store.meta.put({ key: "keyVersion", value: 1 });
    useVault.setState({
      accountKind: "cloud",
      session: {
        userId: bundleV1.id,
        deviceId: devicePair.deviceId,
        approved: true,
        hasRecoveryKey: true,
      },
    });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    stubCloudRotateFetch(bundleV1, devicePair);
    const recipients = await rotationRecipients();

    // 1. Pause inside reencryptVaultItems (store.save after V2 commit while phase === "loading").
    const reencryptStarted = createDeferred();
    const reencryptGate = createDeferred();
    const realSave = store.save.bind(store);
    vi.spyOn(store, "save").mockImplementationOnce(async (encrypted) => {
      reencryptStarted.resolve();
      await reencryptGate.promise;
      return realSave(encrypted);
    });

    const rotatingV2 = rotate(vaultId, recovery, recipients);
    await reencryptStarted.promise;
    expect(useVault.getState().phase).toBe("loading");

    // Same-version V2 re-fetch during reencrypt must NOT self-invalidate rotate.
    const committedV2 = requireValue((await readKeyState(store)).bundle);
    await connectKeys({ bundle: committedV2, version: 2 });
    reencryptGate.resolve();
    await rotatingV2;

    expect(useVault.getState().phase).toBe("open");
    expect((await readKeyState(store)).keyVersion).toBe(2);

    // 2. Now rotate V2 -> V3 and inject a newer V4 (built on committed V3) during reencryptVaultItems -> MUST invalidate.
    const v3ReencryptStarted = createDeferred();
    const v3ReencryptGate = createDeferred();
    vi.spyOn(store, "save").mockImplementationOnce(async (encrypted) => {
      v3ReencryptStarted.resolve();
      await v3ReencryptGate.promise;
      return realSave(encrypted);
    });

    const rotatingV3 = rotate(vaultId, recovery, recipients).then(
      () => undefined,
      (error: unknown) => error,
    );
    await v3ReencryptStarted.promise;

    const committedV3 = requireValue((await readKeyState(store)).bundle);
    const rotatedV4 = await rotateVaultWithNewAccessKey(committedV3, vaultId, recovery);
    rotatedV4.vakBytes.fill(0);
    const v4Connect = connectKeys({ bundle: rotatedV4.bundle, version: 4 });
    await expect.poll(async () => (await readKeyState(store)).pendingKeys?.version).toBe(4);
    v3ReencryptGate.resolve();
    await v4Connect;

    expect(await rotatingV3).toBeInstanceOf(Error);
    expect(useVault.getState().phase).toBe("locked");
    expect(useVault.getState().pendingKeys?.version).toBe(4);
    expect(await isEditorLockAvailable()).toBe(true);
  } finally {
    reset();
  }
});

it("invalidates a re-unlocked V1 open session when a delayed migrateToPasskey POST /api/keys commits V2 from an earlier lockGeneration", async () => {
  const { authenticator, reset } = setupVirtualPasskey();
  try {
    const { recoveryKey: recovery, bundleV1, store } = await createOpenedCloudVault();
    const devicePair = await generateDeviceKeyPair(crypto.randomUUID());
    await commitDeviceIdentity(store, devicePair);
    useVault.setState({
      session: {
        userId: bundleV1.id,
        deviceId: devicePair.deviceId,
        approved: true,
        hasRecoveryKey: true,
      },
    });
    await authenticator.registerInput({
      optionsJSON: {
        challenge: "c-setup-2",
        rp: { name: "Veylo", id: location.hostname },
        user: { id: bundleV1.id, name: "user", displayName: "User" },
        pubKeyCredParams: [{ alg: -7, type: "public-key" }],
      },
    });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const postStarted = createDeferred();
    const postGate = createDeferred();
    const originalFetch = globalThis.fetch;
    const routes = new Map<string, () => Promise<Response> | Response>([
      [
        "POST /api/auth/reauth/options",
        () => Response.json({ challenge: "c2", deviceId: devicePair.deviceId }),
      ],
      ["POST /api/auth/reauth/verify", () => Response.json({ ok: true })],
      [
        "POST /api/keys",
        async () => {
          postStarted.resolve();
          await postGate.promise;
          return Response.json({ version: 2 });
        },
      ],
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          location.origin,
        );
        const handler = routes.get(`${init?.method ?? "GET"} ${url.pathname}`);
        return handler ? handler() : originalFetch(input, init);
      }),
    );

    const migrating = migrateToPasskey(recovery);
    await postStarted.promise;

    // Lock and immediately re-unlock on V1 (newer lockGeneration) while earlier POST /api/keys is still in flight.
    await lockVault(false, false);
    await openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(await isEditorLockAvailable()).toBe(false);

    // Delayed V2 commit completes -> must NOT leave V1 keys open alongside V2 UI bundle; must lock cleanly with V2.
    postGate.resolve();
    await migrating;

    expect(useVault.getState().phase).toBe("locked");
    expect((await readKeyState(store)).keyVersion).toBe(2);
    expect(useVault.getState().bundle?.passkeyAccess?.credentials.length).toBeGreaterThan(0);
    expect(await isEditorLockAvailable()).toBe(true);
  } finally {
    reset();
  }
});
