import * as v from "valibot";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { passkey } from "@/application/account/passkey-mock";
vi.mock("@simplewebauthn/browser", async () => {
  const mock = await import("@/application/account/passkey-mock");
  return {
    startRegistration: mock.passkey.registration,
    startAuthentication: mock.passkey.authentication,
  };
});
import {
  clearLocalChallenges,
  loadAccountLabel,
  loadLocalPasskeys,
  MISSING_LOCAL_PRF_MESSAGE,
} from "@/application/account/local-passkeys.client";
import {
  prepareApprovalRequest,
  rememberRevokedDevices,
  saveDevicePin,
} from "@/application/devices/device-trust.client";
import {
  addPasskey,
  activeStore,
  backup,
  closeAccountStore,
  closeLocalAccount,
  connect,
  createLocalVault,
  generateRecoveryKey,
  initialize,
  listLocalPasskeys,
  lockVault,
  openAccountStore,
  openLocalAccount,
  openVault,
  restore,
  revokePasskey,
  rotate,
  save,
  unlockWithPasskey,
  useVault,
} from "@/application/vault.client";
import { createItem } from "@veylo/core";
import { generateDeviceKeyPair, seal, unlockWithAccessKey } from "@veylo/crypto";
import {
  type SyncEvent,
  encryptedItemSchema,
  eventSchema,
  keyBundleSchema,
  type KeyBundle,
} from "@veylo/shared";
import {
  deleteAllAccountStores,
  readAccountRegistry,
  registerAccount,
  setPendingLogout,
} from "@veylo/storage";
import { jsonBody, requestPath } from "../../../../../tests/fixtures/http";
import legacyBackup from "../../../../../tests/fixtures/legacy-backup.json";
import { VirtualPasskeyAuthenticator } from "../../../../../tests/fixtures/local-passkey";
import { requireValue } from "../../../../../tests/fixtures/required";
import { testSession } from "../../../../../tests/fixtures/session";

const LEGACY_RECOVERY_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
let authenticator: VirtualPasskeyAuthenticator;

beforeEach(async () => {
  clearLocalChallenges();
  localStorage.clear();
  sessionStorage.clear();
  await deleteAllAccountStores();
  useVault.setState(useVault.getInitialState(), true);
  authenticator = new VirtualPasskeyAuthenticator();
  passkey.registration.mockReset().mockImplementation(authenticator.registerInput);
  passkey.authentication.mockReset().mockImplementation(authenticator.authenticateInput);
});

afterEach(async () => {
  clearLocalChallenges();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  try {
    await lockVault();
  } finally {
    closeAccountStore();
    await deleteAllAccountStores();
    localStorage.clear();
    sessionStorage.clear();
    useVault.setState(useVault.getInitialState(), true);
  }
});

it("creates, saves, restarts, and re-unlocks a local Passkey-first vault with zero network calls and no leaked secrets", async () => {
  const fetchSpy = vi.fn(() => {
    throw new Error("Network must not be called for local vault");
  });
  vi.stubGlobal("fetch", fetchSpy);
  const recovery = generateRecoveryKey();

  await createLocalVault(recovery, { passkeyName: "Main Passkey", accountLabel: "Personal Notes" });
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(useVault.getState()).toMatchObject({ phase: "open", accountKind: "local", session: null });

  const secretTitle = "Top Secret Local Draft";
  const page = { ...createItem(), title: secretTitle };
  await save(page);
  const accountId = requireValue(useVault.getState().accountId);
  const store = requireValue(activeStore());
  expect(await loadAccountLabel(store)).toBe("Personal Notes");
  expect(await loadLocalPasskeys(store)).toHaveLength(1);

  const dump = JSON.stringify({
    meta: await store.meta.toArray(),
    items: await store.items.toArray(),
    localStorage: Object.entries(localStorage),
    sessionStorage: Object.entries(sessionStorage),
  });
  const secretPrfB64 = btoa(
    String.fromCharCode(...requireValue(authenticator.credentials.values().next().value).prfSecret),
  );
  expect(dump).not.toContain(recovery);
  expect(dump).not.toContain(secretTitle);
  expect(dump).not.toContain(secretPrfB64);

  const copiedBundle = requireValue(await store.bundle());
  await expect(
    unlockWithAccessKey(copiedBundle, crypto.getRandomValues(new Uint8Array(32))),
  ).rejects.toThrow();

  await lockVault();
  closeAccountStore();
  useVault.setState(useVault.getInitialState(), true);

  await initialize();
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(useVault.getState()).toMatchObject({ phase: "locked", accountId, accountKind: "local" });

  await unlockWithPasskey();
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(useVault.getState()).toMatchObject({ phase: "open" });
  expect(
    useVault.getState().items.some((entry) => entry.id === page.id && entry.title === secretTitle),
  ).toBe(true);
});

it("fails closed on missing PRF, credential mismatch, cancel, tampered wraps, and lock races", async () => {
  const fetchSpy = vi.fn(() => {
    throw new Error("unexpected network");
  });
  vi.stubGlobal("fetch", fetchSpy);
  useVault.setState({ phase: "setup" });
  const recovery = generateRecoveryKey();

  passkey.authentication.mockImplementationOnce(
    (input: Parameters<typeof authenticator.authenticateInput>[0]) =>
      authenticator.authenticateInput(input, { withPrf: false }),
  );
  await expect(createLocalVault(recovery)).rejects.toThrow(MISSING_LOCAL_PRF_MESSAGE);
  expect(useVault.getState().phase).toBe("setup");

  await createLocalVault(recovery);
  const store = requireValue(activeStore());
  await lockVault();

  passkey.authentication.mockRejectedValueOnce(
    new DOMException("User cancelled", "NotAllowedError"),
  );
  await expect(unlockWithPasskey()).rejects.toThrow();
  expect(useVault.getState().phase).toBe("locked");

  const otherAuth = new VirtualPasskeyAuthenticator();
  const badAuth = await otherAuth.register({
    rp: { name: "Veylo", id: window.location.hostname },
    user: { id: "b3RoZXI", name: "Other", displayName: "Other" },
    challenge: "test-challenge",
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  });
  passkey.authentication.mockImplementationOnce(
    (input: Parameters<typeof authenticator.authenticateInput>[0]) =>
      otherAuth.authenticateInput(input, { credentialId: badAuth.id }),
  );
  await expect(unlockWithPasskey()).rejects.toThrow("別の保管庫");

  const bundle = requireValue(await store.bundle());
  const cred = requireValue(bundle.passkeyAccess?.credentials[0]);
  const tamperedKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
  ]);
  const tamperedEnvelope = await seal(
    tamperedKey,
    crypto.getRandomValues(new Uint8Array(32)),
    JSON.stringify(["veylo", 1, "vault-access", bundle.id, cred.id]),
  );
  await store.meta.put({
    key: "bundle",
    value: {
      ...bundle,
      passkeyAccess: {
        ...requireValue(bundle.passkeyAccess),
        credentials: [{ id: cred.id, key: tamperedEnvelope }],
      },
    },
  });
  await expect(unlockWithPasskey()).rejects.toThrow();
  await store.meta.put({ key: "bundle", value: bundle });

  const blocker = Promise.withResolvers<void>();
  const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  const decryptSpy = vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
    const res = await origDecrypt(...args);
    await blocker.promise;
    return res;
  });
  const opening = unlockWithPasskey().catch((err: unknown) => err);
  await expect.poll(() => decryptSpy.mock.calls.length).toBe(1);
  await lockVault();
  blocker.resolve();
  expect(await opening).toBeInstanceOf(Error);
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [] });
});

it("migrates legacy KDF local stores & legacy backups once, supports retry after cancel, and isolates multiple accounts", async () => {
  const parsedLegacyBundle = v.parse(keyBundleSchema, legacyBackup.bundle);
  const legacyStore = await openAccountStore(parsedLegacyBundle.id);
  registerAccount(parsedLegacyBundle.id, "local", true);
  await legacyStore.meta.put({ key: "bundle", value: parsedLegacyBundle });
  for (const item of legacyBackup.items) {
    await legacyStore.items.put({
      id: item.id,
      item: v.parse(encryptedItemSchema, item),
      version: 1,
      localOrder: 0,
    });
  }
  await initialize();
  expect(useVault.getState()).toMatchObject({ phase: "locked", accountId: parsedLegacyBundle.id });
  expect((await legacyStore.bundle())?.kdf).not.toBeNull();

  passkey.registration.mockRejectedValueOnce(new DOMException("cancel", "NotAllowedError"));
  const { migrateLegacyLocalVault } = await import("@/application/vault.client");
  await expect(migrateLegacyLocalVault(LEGACY_RECOVERY_KEY, "Migrated")).rejects.toThrow();
  expect((await legacyStore.bundle())?.kdf).not.toBeNull();
  expect(await loadLocalPasskeys(legacyStore)).toEqual([]);

  await migrateLegacyLocalVault(LEGACY_RECOVERY_KEY, "Migrated", "Legacy Personal");
  expect((await legacyStore.bundle())?.kdf).toBeNull();
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().items.some((entry) => entry.title === "旧メモ")).toBe(true);
  await expect(migrateLegacyLocalVault(LEGACY_RECOVERY_KEY)).rejects.toThrow(
    "パスキーに対応しています",
  );

  await lockVault();
  await unlockWithPasskey();
  expect(useVault.getState().items.some((entry) => entry.title === "旧メモ")).toBe(true);

  await closeLocalAccount();
  const recoveryB = generateRecoveryKey();
  await createLocalVault(recoveryB, { accountLabel: "Second Local" });
  const idB = requireValue(useVault.getState().accountId);
  expect(idB).not.toBe(parsedLegacyBundle.id);
  expect(readAccountRegistry().accounts.filter((a) => a.kind === "local")).toHaveLength(2);
  await save({ ...createItem(), title: "Account B Only" });

  await closeLocalAccount();
  await openLocalAccount(parsedLegacyBundle.id);
  await unlockWithPasskey();
  expect(useVault.getState().items.some((entry) => entry.title === "旧メモ")).toBe(true);
  expect(useVault.getState().items.some((entry) => entry.title === "Account B Only")).toBe(false);

  // Restore legacy backup cleanly into an empty store via recovery key
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.setState(useVault.getInitialState(), true);
  await restore(JSON.stringify(legacyBackup), LEGACY_RECOVERY_KEY);
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().items.some((entry) => entry.title === "旧メモ")).toBe(true);
});

it("manages spare local passkeys, recovery fallback, local rotation, and local-to-cloud sync migration", async () => {
  const recovery = generateRecoveryKey();
  await createLocalVault(recovery, { passkeyName: "Laptop" });
  const page = { ...createItem(), title: "Local Before Rotation" };
  await save(page);

  await addPasskey(undefined, "YubiKey");
  const list = await listLocalPasskeys();
  expect(list.map((entry) => entry.name)).toEqual(["Laptop", "YubiKey"]);
  const primaryId = list[0].id;
  const spareId = list[1].id;

  await lockVault();
  passkey.authentication.mockImplementationOnce(
    (input: Parameters<typeof authenticator.authenticateInput>[0]) =>
      authenticator.authenticateInput(input, { credentialId: spareId }),
  );
  await unlockWithPasskey();
  expect(useVault.getState().phase).toBe("open");

  await revokePasskey(primaryId);
  expect((await listLocalPasskeys()).map((entry) => entry.id)).toEqual([spareId]);
  await expect(revokePasskey(spareId)).rejects.toThrow("最後の有効なパスキー");

  const vaultId = requireValue(useVault.getState().bundle?.vaults[0]).id;
  await rotate(vaultId, recovery);
  expect((await activeStore()?.bundle())?.vaults[0].keyVersion).toBe(2);
  const exported = await backup(recovery);
  expect(exported).toBeTruthy();

  // Recovery unlock + spare passkey re-registration after clearing local passkey
  await lockVault();
  await openVault(recovery);
  await addPasskey(recovery, "Replacement");
  expect(await listLocalPasskeys()).toHaveLength(2);

  // Failed local -> cloud sync enablement keeps local vault usable offline
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const path = requestPath(input);
      if (path.endsWith("/options")) {
        return Response.json({
          challenge: "cloud-reg",
          expiresAt: Date.now() + 300000,
          rp: { name: "Veylo", id: window.location.hostname },
          user: { id: "dXNlcg", name: "Veylo", displayName: "Veylo" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          deviceId: crypto.randomUUID(),
        });
      }
      return Response.json({ error: "SERVER_ERROR" }, { status: 500 });
    }),
  );
  await expect(connect("register", recovery, "Cloud Passkey")).rejects.toThrow();
  expect(useVault.getState().accountKind).toBe("local");
  await lockVault();
  vi.stubGlobal("fetch", () => {
    throw new Error("must remain local after failed cloud upgrade");
  });
  await unlockWithPasskey();
  expect(useVault.getState().items.some((entry) => entry.title === "Local Before Rotation")).toBe(
    true,
  );

  // Successful local -> cloud sync enablement replaces local credentials and upgrades accountKind
  let serverBundle: KeyBundle | undefined;
  let serverCursor = 0;
  const serverEvents: SyncEvent[] = [];
  const regDeviceId = crypto.randomUUID();
  const handleSyncRequest = (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = jsonBody(init);
      const item = v.parse(encryptedItemSchema, body.item);
      serverCursor += 1;
      const event = v.parse(eventSchema, {
        cursor: serverCursor,
        item,
        mutationId: body.id,
        version: 1,
      });
      serverEvents.push(event);
      return Response.json(event);
    }
    const reqCursor = Number(
      new URL(path, window.location.origin).searchParams.get("cursor") ?? "0",
    );
    const events = serverEvents.filter((entry) => entry.cursor > reqCursor);
    return Response.json({ events, cursor: events.at(-1)?.cursor ?? reqCursor, more: false });
  };
  const cloudFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = requestPath(input);
    if (path.endsWith("/options")) {
      return Response.json({
        challenge: "cloud-reg-ok",
        expiresAt: Date.now() + 300000,
        rp: { name: "Veylo", id: window.location.hostname },
        user: { id: "dXNlcg", name: "Veylo", displayName: "Veylo" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        deviceId: regDeviceId,
      });
    }
    if (path === "/api/auth/register/verify") {
      serverBundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
      return Response.json({ userId: serverBundle.id, approved: true, deviceId: regDeviceId });
    }
    if (path === "/api/keys") return Response.json({ bundle: serverBundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    if (path === "/api/sync" || path.startsWith("/api/sync?")) return handleSyncRequest(path, init);
    return Response.json({ events: [], cursor: 0, more: false });
  });
  vi.stubGlobal("fetch", cloudFetch);
  await connect("register", recovery, "Cloud Key");
  expect(useVault.getState()).toMatchObject({ accountKind: "cloud", session: { approved: true } });
  expect((await activeStore()?.bundle())?.passkeyAccess?.credentials).toHaveLength(1);
});

it("allows offline PRF unlock for synced vaults only when strict local preconditions pass", async () => {
  const recovery = generateRecoveryKey();
  await createLocalVault(recovery);
  const store = requireValue(activeStore());
  const accountId = requireValue(useVault.getState().accountId);
  const deviceId = crypto.randomUUID();
  const devicePair = await generateDeviceKeyPair(deviceId);
  registerAccount(accountId, "cloud", true);
  await store.meta.put({ key: "userId", value: accountId });
  await store.meta.put({ key: "keyVersion", value: 1 });
  await store.meta.put({ key: "deviceIdentity", value: devicePair });
  await save({ ...createItem(), title: "Synced Offline Note" });
  await lockVault();
  useVault.setState({
    accountKind: "cloud",
    session: testSession(true, deviceId),
    phase: "locked",
  });

  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await unlockWithPasskey();
  expect(useVault.getState()).toMatchObject({ phase: "open", session: null });
  expect(useVault.getState().items.some((entry) => entry.title === "Synced Offline Note")).toBe(
    true,
  );

  await lockVault();
  const session = { approved: true, userId: accountId, deviceId };
  await prepareApprovalRequest(store, session, devicePair, "renew");
  await expect(unlockWithPasskey()).rejects.toThrow();
  await store.meta.delete(`deviceApproval:${accountId}:${deviceId}`);

  setPendingLogout(accountId);
  useVault.setState({ pendingLogout: true });
  await expect(unlockWithPasskey()).rejects.toThrow("ログアウト");
  setPendingLogout(null);
  useVault.setState({ pendingLogout: false });

  await store.meta.put({
    key: "pendingKeys",
    value: { bundle: requireValue(await store.bundle()), version: 2 },
  });
  await expect(unlockWithPasskey()).rejects.toThrow();
  await store.meta.delete("pendingKeys");

  await saveDevicePin(store, accountId, {
    id: deviceId,
    signPublicKey: devicePair.signPublicKey,
    encryptPublicKey: devicePair.encryptPublicKey,
    keyFingerprint: devicePair.fingerprint,
  });
  await rememberRevokedDevices(store, accountId, [deviceId]);
  await expect(unlockWithPasskey()).rejects.toThrow();

  await store.meta.delete("deviceIdentity");
  await expect(unlockWithPasskey()).rejects.toThrow();
  onlineSpy.mockRestore();
});
