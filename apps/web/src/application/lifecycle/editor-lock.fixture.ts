import { afterEach, vi } from "vite-plus/test";
import { passkey } from "@/application/account/passkey-mock";
import {
  activeStore,
  closeAccountStore,
  createLocalVault,
  generateRecoveryKey,
  lockVault,
  openAccountStore,
  openVault,
  save,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import { setupVault } from "../../../../../packages/crypto/src/index";
import { requireValue } from "../../../../../packages/shared/src/index";
import { deleteAllAccountStores, registerAccount } from "../../../../../packages/storage/src/index";
import { routeFetch, type FetchRouteHandler } from "../../../../../tests/fixtures/http";
import { VirtualPasskeyAuthenticator } from "../../../../../tests/fixtures/local-passkey";

export function registerLockHooks() {
  afterEach(async () => {
    await lockVault(false, false);
    closeAccountStore();
    await deleteAllAccountStores();
    localStorage.clear();
    useVault.reset();
    vi.restoreAllMocks();
  });
}

export function setupVirtualPasskey() {
  const authenticator = new VirtualPasskeyAuthenticator();
  passkey.registration.mockImplementation(
    (input: Parameters<typeof authenticator.registerInput>[0]) =>
      authenticator.registerInput(input),
  );
  passkey.authentication.mockImplementation(
    (input: Parameters<typeof authenticator.authenticateInput>[0]) =>
      authenticator.authenticateInput(input),
  );
  return () => {
    passkey.registration.mockReset();
    passkey.authentication.mockReset();
  };
}

export function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function holdExternalEditorLock() {
  const acquired = createDeferred();
  const release = createDeferred();
  const done = navigator.locks.request("veylo-editor", async () => {
    acquired.resolve();
    await release.promise;
  });
  return { acquired: acquired.promise, release: release.resolve, done };
}

export async function isEditorLockAvailable() {
  let available = false;
  await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
    available = Boolean(lock);
  });
  return available;
}

export async function createOpenedLocalVault() {
  const created = await setupVault(generateRecoveryKey());
  created.vakBytes.fill(0);
  const store = await openAccountStore(created.bundle.id);
  registerAccount(created.bundle.id, "local", true);
  useVault.reset({
    phase: "setup",
    accountId: created.bundle.id,
    hasLocalVault: true,
  });
  await store.meta.put({ key: "bundle", value: created.bundle });
  await openVault(created.recoveryKey);
  return created.recoveryKey;
}

afterEach(async () => {
  await lockVault(false, false);
  closeAccountStore();
  await deleteAllAccountStores();
  localStorage.clear();
  useVault.reset();
  vi.restoreAllMocks();
});

export async function setupCloudRotateFixture() {
  const recovery = generateRecoveryKey();
  await createLocalVault(recovery);
  const store = requireValue(activeStore());
  const bundle = requireValue(useVault.getState().bundle);
  const vaultId = bundle.vaults[0].id;
  const item = createItem();
  item.title = "reconciled across uncertain rotation";
  await save(item);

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
  const confirmation = {
    userId: bundle.id,
    deviceId: devicePair.deviceId,
    recipients: [{ id: devicePair.deviceId, keyFingerprint: devicePair.fingerprint }],
  };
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
  ]);
  return { recovery, store, bundle, vaultId, item, confirmation, routes };
}

export function stubRoutedKeysFetch(
  overrides: Record<string, FetchRouteHandler>,
  routes?: Map<string, () => Response>,
  originalFetch = globalThis.fetch,
) {
  vi.stubGlobal(
    "fetch",
    routeFetch(overrides, (path, init) => routes?.get(path)?.() ?? originalFetch(path, init)),
  );
}
