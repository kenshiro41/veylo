import * as v from "valibot";
import { vi, expect, it, onTestFinished } from "vite-plus/test";
import { testSession } from "../../../../../tests/fixtures/session";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { currentDb, registerFixtureHooks, initial } from "@/application/account/vault-auth.fixture";
import { readPage } from "@/application/pages/page-crdt.client";
import {
  initialize,
  lockVault,
  markPageDirty,
  openVault,
  pageDocument,
  rotate,
  rotationRecipients,
  save,
  syncNow,
  useVault,
  watchVault,
} from "@/application/vault.client";
import { createItem } from "@veylo/core";
import {
  generateDeviceKeyPair,
  generateRecoveryKey,
  rotateVaultWithNewAccessKey,
  seal,
} from "@veylo/crypto";
import { keyBundleSchema, type KeyBundle } from "@veylo/shared";
import { jsonBody } from "../../../../../tests/fixtures/http";
registerFixtureHooks();

async function seedCloudDevice(deviceId: string) {
  const pair = await generateDeviceKeyPair(deviceId);
  await currentDb().meta.put({ key: "deviceIdentity", value: pair });
  return {
    id: deviceId,
    name: "Primary",
    status: "approved",
    createdAt: 0,
    lastSeenAt: 0,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  };
}

function createRotationFetch(
  deviceId: string,
  device: Awaited<ReturnType<typeof seedCloudDevice>>,
  initialPublished: KeyBundle,
  onSync?: () => Promise<Response>,
) {
  let published = initialPublished;
  let lastBaseVersion: unknown;
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/options")) {
      return Response.json({
        challenge: "challenge",
        rp: { name: "Veylo" },
        user: { id: "user", name: "user", displayName: "user" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        deviceId,
      });
    }
    if (path.endsWith("/verify")) return Response.json({ ok: true });
    if (path === "/api/devices") return Response.json([device]);
    if (path === "/api/keys" && init?.method === "POST") {
      const payload = jsonBody(init);
      lastBaseVersion = payload.baseVersion;
      published = v.parse(keyBundleSchema, payload.bundle);
      return Response.json({ version: 8 });
    }
    if (path === "/api/keys") return Response.json({ bundle: published, version: 8 });
    if (path === "/api/workspaces") return Response.json([]);
    if (onSync && path.startsWith("/api/sync")) return onSync();
    return Response.json({ events: [], cursor: 0, more: false });
  });
  return {
    fetchMock,
    getPublished: () => published,
    getLastBaseVersion: () => lastBaseVersion,
  };
}

function failUpdatingMetaKey(targetKey: string) {
  return (_changes: unknown, key: unknown) => {
    if (key === targetKey) {
      throw new DOMException("disk full", "QuotaExceededError");
    }
  };
}

function createInitSessionFetch() {
  return vi.fn(async (path: string) => {
    if (path === "/api/me") {
      return Response.json({
        userId: initial.bundle.id,
        approved: true,
        deviceId: crypto.randomUUID(),
      });
    }
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    return Response.json({ events: [], cursor: 0, more: false });
  });
}

it("rolls back both local key records after a failed rotation save and recovers through sync", async () => {
  const session = testSession();
  useVault.setState({ session });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const device = await seedCloudDevice(session.deviceId);
  const server = createRotationFetch(session.deviceId, device, initial.bundle);
  vi.stubGlobal("fetch", server.fetchMock);
  const confirmation = await rotationRecipients();
  const fail = failUpdatingMetaKey("bundle");
  const db = currentDb();
  db.meta.hook("updating", fail);
  onTestFinished(() => db.meta.hook("updating").unsubscribe(fail));
  await expect(
    rotate(initial.bundle.vaults[0].id, initial.recoveryKey, confirmation),
  ).rejects.toThrow("disk full");
  db.meta.hook("updating").unsubscribe(fail);
  expect(server.getLastBaseVersion()).toBe(7);

  currentDb().close();
  await currentDb().open();
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
  expect(useVault.getState().bundle).toEqual(initial.bundle);
  await syncNow();
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    pendingKeys: { bundle: server.getPublished(), version: 8 },
  });
  await openVault(initial.recoveryKey);
  expect(useVault.getState().phase).toBe("open");
  expect(await currentDb().bundle()).toEqual(server.getPublished());
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(8);
});

it("rolls back both local key records after a failed sync save and recovers through sync", async () => {
  const session = testSession();
  useVault.setState({ session });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const device = await seedCloudDevice(session.deviceId);
  const rotated = (
    await rotateVaultWithNewAccessKey(
      initial.bundle,
      initial.bundle.vaults[0].id,
      initial.recoveryKey,
    )
  ).bundle;
  const server = createRotationFetch(session.deviceId, device, rotated);
  vi.stubGlobal("fetch", server.fetchMock);
  await syncNow();
  const fail = failUpdatingMetaKey("keyVersion");
  const db = currentDb();
  db.meta.hook("updating", fail);
  onTestFinished(() => db.meta.hook("updating").unsubscribe(fail));
  await expect(openVault(initial.recoveryKey)).rejects.toThrow("disk full");
  db.meta.hook("updating").unsubscribe(fail);

  currentDb().close();
  await currentDb().open();
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
  expect(useVault.getState().bundle).toEqual(initial.bundle);
  await syncNow();
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    pendingKeys: { bundle: server.getPublished(), version: 8 },
  });
  await openVault(initial.recoveryKey);
  expect(useVault.getState().phase).toBe("open");
  expect(await currentDb().bundle()).toEqual(server.getPublished());
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(8);
});

it("keeps the local vault usable if a new recovery wrap opens to a different vault key", async () => {
  const item = createItem();
  await save(item);
  const rotated = await rotateVaultWithNewAccessKey(
    initial.bundle,
    initial.bundle.vaults[0].id,
    initial.recoveryKey,
  );
  rotated.vakBytes.fill(0);
  const malicious = rotated.bundle;
  const vault = malicious.vaults[0];
  const badRecoveryKey = generateRecoveryKey();
  const fakeAesKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  vault.master = await seal(
    fakeAesKey,
    crypto.getRandomValues(new Uint8Array(32)),
    JSON.stringify(["veylo", 1, "vmk", malicious.id, vault.id, vault.keyVersion, "master"]),
  );
  useVault.setState({ session: testSession() });
  await currentDb().meta.put({ key: "keyVersion", value: 1 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ bundle: malicious, version: 2 })),
  );
  await syncNow();
  await expect(openVault(badRecoveryKey)).rejects.toThrow();
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  await currentDb().meta.delete("pendingKeys");
  useVault.setState({ pendingKeys: undefined });
  await openVault(initial.recoveryKey);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
});
it("reauthenticates cloud rotation before publishing keys and synchronizing", async () => {
  const session = testSession();
  useVault.setState({ session });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const device = await seedCloudDevice(session.deviceId);
  const server = createRotationFetch(session.deviceId, device, initial.bundle);
  vi.stubGlobal("fetch", server.fetchMock);
  await rotate(initial.bundle.vaults[0].id, initial.recoveryKey, await rotationRecipients());
  expect(server.getLastBaseVersion()).toBe(7);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(8);
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(2);
  expect(useVault.getState()).toMatchObject({ phase: "open", syncStatus: "同期済み" });
});
it("clears reopened page state when synchronization fails after key rotation", async () => {
  const item = { ...createItem(), title: "Private page" };
  await save(item);
  const session = testSession();
  useVault.setState({ session });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const device = await seedCloudDevice(session.deviceId);
  const close = vi.fn();
  const Socket = vi.fn(
    class {
      close = close;
      addEventListener() {}
    },
  );
  vi.stubGlobal("WebSocket", Socket);
  let page: ReturnType<typeof pageDocument> | undefined;
  let stateBeforeFailure: ReturnType<typeof useVault.getState> | undefined;
  let pageBeforeFailure: ReturnType<typeof readPage> | undefined;
  const server = createRotationFetch(session.deviceId, device, initial.bundle, async () => {
    stateBeforeFailure = useVault.getState();
    page = pageDocument(item.id);
    pageBeforeFailure = readPage(page);
    markPageDirty(item.id);
    useVault.setState({ saveFailed: true });
    watchVault();
    await vi.waitFor(() => expect(Socket).toHaveBeenCalledOnce());
    throw new TypeError("sync unavailable");
  });
  vi.stubGlobal("fetch", server.fetchMock);
  await expect(
    rotate(initial.bundle.vaults[0].id, initial.recoveryKey, await rotationRecipients()),
  ).rejects.toThrow("sync unavailable");
  expect(stateBeforeFailure).toMatchObject({ phase: "open", items: [item] });
  expect(pageBeforeFailure).toEqual(item);
  expect(() => pageDocument(item.id)).toThrow("ページが見つかりません");
  expect(page?.doc.isDestroyed).toBe(true);
  expect(close).toHaveBeenCalledOnce();
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    items: [],
    selected: null,
    workspaces: [],
    workspaceId: null,
    unsaved: 0,
    saveFailed: false,
  });
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(2);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(8);
  await openVault(initial.recoveryKey);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
});
it("initializes an authenticated session and synchronizes only after approval", async () => {
  await lockVault();
  vi.stubGlobal("fetch", createInitSessionFetch());
  await initialize();
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    session: { approved: true },
    syncStatus: "保管庫を解除して同期してください",
  });
});
