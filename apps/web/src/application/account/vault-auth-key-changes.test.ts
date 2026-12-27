import * as v from "valibot";
import { vi, expect, it } from "vite-plus/test";
import { testSession } from "../../../../../tests/fixtures/session";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { passkey } from "@/application/account/passkey-mock";
import { currentDb, registerFixtureHooks, initial } from "@/application/account/vault-auth.fixture";
import {
  closeAccountStore,
  connect,
  disconnect,
  connectKeys,
  createLocalVault,
  lockVault,
  openVault,
  reauthenticate,
  rotate,
  rotationRecipients,
  unlockWithPasskey,
  useVault,
} from "@/application/vault.client";
import {
  deriveRecoveryPublicKey,
  generateDeviceKeyPair,
  generateRecoveryKey,
  verifyRecoverySignature,
} from "@veylo/crypto";
import { recoveryChangeTranscript } from "@veylo/shared";
import { keysUpdateSchema } from "@veylo/shared/requests";
import { deleteAllAccountStores } from "@veylo/storage";
import { jsonBody } from "../../../../../tests/fixtures/http";
import { VirtualPasskeyAuthenticator } from "../../../../../tests/fixtures/local-passkey";
import { requireValue } from "../../../../../tests/fixtures/required";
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
it("submits reauthentication responses and signed deviceProof to the bound session endpoint", async () => {
  const reauthDeviceId = crypto.randomUUID();
  const fetch = vi.fn(async (_path: string, _init?: RequestInit) =>
    Response.json({
      challenge: "challenge",
      rp: { name: "Veylo" },
      user: { id: "user", name: "user", displayName: "user" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      deviceId: reauthDeviceId,
    }),
  );
  vi.stubGlobal("fetch", fetch);
  await reauthenticate();
  expect(fetch.mock.calls[0][0]).toBe("/api/auth/reauth/options");
  expect(fetch).toHaveBeenLastCalledWith(
    "/api/auth/reauth/verify",
    expect.objectContaining({ method: "POST" }) as unknown,
  );
  expect(jsonBody(fetch.mock.calls[1]?.[1])).toMatchObject({
    response: { id: "authentication-response", clientExtensionResults: {} },
    deviceProof: { deviceId: reauthDeviceId },
  });
});
it("rejects a registered vault's rotation after logout and can still reconnect", async () => {
  useVault.setState({ session: testSession() });
  await currentDb().meta.put({ key: "userId", value: initial.bundle.id });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const fetch = createReconnectFetch();
  vi.stubGlobal("fetch", fetch);
  await disconnect();
  fetch.mockClear();
  await expect(rotate(initial.bundle.vaults[0].id, initial.recoveryKey)).rejects.toThrow(
    "オンライン",
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
  expect(useVault.getState()).toMatchObject({ phase: "open", bundle: initial.bundle });
  await connect("login");
  expect(useVault.getState()).toMatchObject({
    session: { approved: true },
    syncStatus: "同期済み",
  });
});
function configureRejectedRotationState(condition: "offline" | "unapproved" | "version-only") {
  useVault.setState({
    session: condition === "version-only" ? null : testSession(condition === "offline"),
  });
  if (condition === "offline") vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
}
it.for(["offline", "unapproved", "version-only"] as const)(
  "rejects key changes for a registered vault that is %s",
  async (condition) => {
    await currentDb().meta.put({ key: "keyVersion", value: 7 });
    configureRejectedRotationState(condition);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(rotate(initial.bundle.vaults[0].id, initial.recoveryKey)).rejects.toThrow(
      "オンライン",
    );
    expect(await currentDb().bundle()).toEqual(initial.bundle);
    expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
    expect(fetch).not.toHaveBeenCalled();
  },
);
it("requires a connection for a bound account even before its first key upload", async () => {
  await currentDb().meta.put({ key: "userId", value: initial.bundle.id });
  await expect(rotate(initial.bundle.vaults[0].id, initial.recoveryKey)).rejects.toThrow(
    "オンライン",
  );
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBeUndefined();
});
it("keeps local-only rotation changes available offline", async () => {
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset();
  const auth = new VirtualPasskeyAuthenticator();
  passkey.registration.mockImplementation(auth.registerInput);
  passkey.authentication.mockImplementation(auth.authenticateInput);
  const recovery = generateRecoveryKey();
  await createLocalVault(recovery, { passkeyName: "Main" });
  const vaultId = requireValue(useVault.getState().bundle?.vaults[0]).id;
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await rotate(vaultId, recovery);
  await lockVault();
  await unlockWithPasskey();
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
  const nextRecoveryKey = generateRecoveryKey();
  await rotate(vaultId, { recoveryKey: recovery, nextRecoveryKey });
  await lockVault();
  await expect(openVault(recovery)).rejects.toThrow();
  await openVault(nextRecoveryKey);
  expect(useVault.getState().bundle?.passkeyAccess?.recoveryVersion).toBe(2);
  await lockVault();
  await unlockWithPasskey();
  expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(3);
});
it("preserves the old keys and local key version after a failed cloud key CAS", async () => {
  const session = testSession();
  useVault.setState({ session });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const device = await seedCloudDevice(session.deviceId);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({
        challenge: "challenge",
        rp: { name: "Veylo" },
        user: { id: "user", name: "user", displayName: "user" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        deviceId: session.deviceId,
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json([device]))
    .mockResolvedValueOnce(Response.json({ error: "KEY_CONFLICT" }, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  await expect(
    rotate(initial.bundle.vaults[0].id, initial.recoveryKey, await rotationRecipients()),
  ).rejects.toMatchObject({
    status: 409,
  });
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
  expect(useVault.getState()).toMatchObject({ phase: "locked", bundle: initial.bundle });
  expect(jsonBody(fetch.mock.calls[3][1]).baseVersion).toBe(7);
});
function createReconnectFetch() {
  return vi.fn(async (path: string) => {
    if (path.endsWith("/options")) {
      return Response.json({
        challenge: "challenge",
        rp: { name: "Veylo" },
        user: { id: "user", name: "user", displayName: "user" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        deviceId: crypto.randomUUID(),
      });
    }
    if (path.endsWith("/verify")) {
      return Response.json({
        userId: initial.bundle.id,
        approved: true,
        deviceId: crypto.randomUUID(),
      });
    }
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 7 });
    if (path === "/api/workspaces") return Response.json([]);
    return Response.json({ events: [], cursor: 0, more: false });
  });
}

function createCloudRotationFetch(
  deviceId: string,
  device: Awaited<ReturnType<typeof seedCloudDevice>>,
) {
  let storedBundle = initial.bundle;
  let lastKeysUpdate: v.InferOutput<typeof keysUpdateSchema> | undefined;
  let lastKeysRawBody = "";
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
      const body = jsonBody(init);
      lastKeysRawBody = JSON.stringify(body);
      lastKeysUpdate = v.parse(keysUpdateSchema, body);
      storedBundle = lastKeysUpdate.bundle;
      return Response.json({ version: 8 });
    }
    if (path === "/api/keys") return Response.json({ bundle: storedBundle, version: 8 });
    if (path === "/api/workspaces") return Response.json([]);
    return Response.json({ events: [], cursor: 0, more: false });
  });
  return {
    fetchMock,
    getLastKeysUpdate: () => lastKeysUpdate,
    getLastKeysRawBody: () => lastKeysRawBody,
    getStoredBundle: () => storedBundle,
  };
}

it("persists a reauthenticated cloud rotation without reissuing the recovery key", async () => {
  const session = testSession();
  useVault.setState({ session });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const device = await seedCloudDevice(session.deviceId);
  const server = createCloudRotationFetch(session.deviceId, device);
  vi.stubGlobal("fetch", server.fetchMock);
  await rotate(initial.bundle.vaults[0].id, initial.recoveryKey, await rotationRecipients());
  const request = requireValue(server.getLastKeysUpdate());
  expect(request.recoveryChange).toBeUndefined();
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(8);
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(2);
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().phase).toBe("open");
});

it("persists a reauthenticated cloud rotation with recovery key reissue", async () => {
  const session = testSession();
  useVault.setState({ session });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const device = await seedCloudDevice(session.deviceId);
  const nextRecoveryKey = generateRecoveryKey();
  const server = createCloudRotationFetch(session.deviceId, device);
  vi.stubGlobal("fetch", server.fetchMock);
  await rotate(
    initial.bundle.vaults[0].id,
    { recoveryKey: initial.recoveryKey, nextRecoveryKey },
    await rotationRecipients(),
  );
  const request = requireValue(server.getLastKeysUpdate());
  const change = requireValue(request.recoveryChange);
  expect(server.getLastKeysRawBody()).not.toContain(nextRecoveryKey);
  expect(server.getLastKeysRawBody()).not.toContain(initial.recoveryKey);
  const { recoveryPublicKey, previousSignature, recoverySignature } = change;
  const { id: userId } = initial.bundle;
  expect(recoveryPublicKey).toBe(await deriveRecoveryPublicKey(nextRecoveryKey, userId));
  const transcript = recoveryChangeTranscript({
    userId,
    deviceId: session.deviceId,
    baseVersion: 7,
    bundle: server.getStoredBundle(),
    recoveryPublicKey,
  });
  expect(
    await verifyRecoverySignature(initial.recoveryPublicKey, previousSignature, transcript),
  ).toBe(true);
  expect(await verifyRecoverySignature(recoveryPublicKey, recoverySignature, transcript)).toBe(
    true,
  );
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(8);
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(2);
  await lockVault();
  await expect(openVault(initial.recoveryKey)).rejects.toThrow();
  await openVault(nextRecoveryKey);
  expect(useVault.getState().phase).toBe("open");
});

it("rejects a malformed keys response without changing the local bundle or version", async () => {
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ bundle: initial.bundle, version: 7.5 })),
  );
  await expect(connectKeys()).rejects.toThrow();
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
  expect(useVault.getState().phase).toBe("open");
});
