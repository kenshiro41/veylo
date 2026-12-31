import * as v from "valibot";
import { vi, expect, it } from "vite-plus/test";
vi.mock("@veylo/db", async () => {
  const { accounts, items } = await import("./api-mocks");
  return {
    D1AccountRepository: function () {
      return accounts;
    },
    D1ItemRepository: function () {
      return items;
    },
  };
});
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);
import { tokenHash } from "@veylo/auth";
import { encryptedItem } from "../../../../tests/fixtures/encrypted"; // Mock only external persistence and the authenticator; exercise real routing, schemas and hashing.
import {
  storedFile,
  registerFixtureHooks,
  accounts,
  webauthn,
  bundle,
  userId,
  deviceId,
  chromeUserAgent,
  env,
  files,
  call,
  result,
  cookies,
  makeDeviceProof,
  wrapVaultAccessKeyForDevice,
} from "./api.fixture";
registerFixtureHooks();
it("rejects an invitation created with a retired workspace key", async () => {
  const id = crypto.randomUUID();
  accounts.vault.mockResolvedValueOnce({ id, userId, kind: "workspace", keyVersion: 2 });
  accounts.addInvitation.mockResolvedValueOnce({ meta: { changes: 0 } });
  expect(
    (
      await call(`/workspaces/${id}/invitations`, {
        id: crypto.randomUUID(),
        token: "A".repeat(43),
        encryptedKey: bundle.vaults[0].master,
      })
    ).status,
  ).toBe(409);
});
it("rejects old-generation file writes and fences metadata registration against rotation", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  accounts.vault.mockResolvedValue({ ...bundle.vaults[0], keyVersion: 2, userId, writable: true });
  expect((await call(`/files/${asset.id}`, asset, "PUT")).status).toBe(422);
  expect(files.put).not.toHaveBeenCalled();
  accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
  expect((await call(`/files/${asset.id}`, { ...asset, keyVersion: 2 }, "PUT")).status).toBe(422);
  expect(files.put).toHaveBeenCalledWith(
    expect.stringMatching(new RegExp(`^${userId}/${asset.id}/2/[0-9a-f-]{36}$`)) as unknown,
    expect.any(Uint8Array) as unknown,
    expect.any(Object) as unknown,
  );
  accounts.attachment.mockResolvedValueOnce({ objectKey: `${userId}/${asset.id}` });
  expect((await call(`/files/${asset.id}`, { ...asset, keyVersion: 2 }, "PUT")).status).toBe(409);
});
it("validates attachment ownership, path identity and conditional streaming", async () => {
  const item = encryptedItem();
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  expect((await call(`/files/${crypto.randomUUID()}`, asset, "PUT")).status).toBe(404);
  for (const vault of [
    undefined,
    { deleted: true, kind: "notes" },
    { deleted: false, kind: "passwords" },
  ]) {
    accounts.vault.mockResolvedValueOnce(vault);
    expect((await call(`/files/${asset.id}`, asset, "PUT")).status).toBe(404);
  }
  expect(files.put).not.toHaveBeenCalled();
  expect(await result(await call(`/files/${asset.id}`))).toStrictEqual({
    status: 404,
    body: { error: "ATTACHMENT_NOT_FOUND" },
  });
  accounts.readableAttachment.mockResolvedValue({
    vaultId: asset.vaultId,
    objectKey: `${userId}/${asset.id}`,
  });
  files.get.mockResolvedValueOnce(storedFile(JSON.stringify(asset)));
  expect(await result(await call(`/files/${asset.id}`))).toStrictEqual({
    status: 200,
    body: asset,
  });
  expect(files.get).toHaveBeenLastCalledWith(`${userId}/${asset.id}`);
  accounts.readableAttachment.mockResolvedValueOnce(undefined);
  expect(await result(await call(`/files/${asset.id}`))).toStrictEqual({
    status: 404,
    body: { error: "ATTACHMENT_NOT_FOUND" },
  });
  files.get.mockResolvedValueOnce(null);
  expect(await result(await call(`/files/${asset.id}`))).toStrictEqual({
    status: 502,
    body: { error: "ATTACHMENT_STORAGE_MISSING" },
  });
  expect(files.get).toHaveBeenLastCalledWith(`${userId}/${asset.id}`);
  const path = `/files/${asset.id}`;
  const raw = JSON.stringify(asset, null, 2);
  files.get.mockResolvedValueOnce(storedFile(raw));
  const streamed = await call(path, undefined, "GET", { "If-None-Match": '"other"' });
  expect(streamed.headers.get("Cache-Control")).toBe("private, no-cache");
  expect(streamed.headers.get("ETag")).toBe('"etag"');
  expect(streamed.headers.get("Content-Type")).toContain("application/json");
  expect(await streamed.text()).toBe(raw);
  for (const tag of ['"etag"', '"other", W/"etag"', "*"]) {
    files.get.mockResolvedValueOnce(storedFile(raw));
    const cached = await call(path, undefined, "GET", { "If-None-Match": tag });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("ETag")).toBe('"etag"');
    expect(cached.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(cached.body).toBeNull();
  }
  expect((await call("/files/invalid")).status).toBe(400);
});
it("issues single-use registration challenges with secure production cookie attributes", async () => {
  env.APP_ORIGIN = "https://vault.example.org";
  env.RP_ID = "vault.example.org";
  accounts.account.mockImplementationOnce(async () => {});
  webauthn.generateRegistrationOptions.mockResolvedValue({ challenge: "challenge-value" });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  accounts.addChallenge.mockImplementationOnce(async () => {
    clock.mockReturnValue(now + 1000);
  });
  const response = await call("/auth/register/options", { bundleId: userId });
  expect(response.status).toBe(200);
  expect(v.parse(v.object({ expiresInMs: v.number() }), await response.json())).toStrictEqual({
    expiresInMs: 299000,
  });
  expect(cookies()).toMatch(/__Host-veylo_challenge=[A-Za-z0-9_-]{43}(?:;|$)/);
  expect(
    cookies()
      .split(";")
      .map((attribute) => attribute.trim()),
  ).toStrictEqual(
    expect.arrayContaining([
      "Max-Age=300",
      "Path=/",
      "HttpOnly",
      "Secure",
      "SameSite=Strict",
    ]) as unknown,
  );
  expect(accounts.addChallenge).toHaveBeenCalledWith(
    expect.objectContaining({
      purpose: "register",
      userId,
      sessionId: null,
      challenge: "challenge-value",
      expiresAt: now + 300000,
    }) as unknown,
  );
  expect(webauthn.generateRegistrationOptions).toHaveBeenCalledWith(
    expect.objectContaining({
      rpID: env.RP_ID,
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    }) as unknown,
  );
  expect((await call("/auth/register/options", { bundleId: userId })).status).toBe(409);
});
const syncedBundle = {
  ...bundle,
  kdf: null,
  passkeyAccess: {
    v: 1 as const,
    keyVersion: 1,
    recovery: bundle.vaults[0].recovery,
    credentials: [],
  },
};
const recoveryPublicKey = "R".repeat(43);

async function makeRegisterBody(challenge: string) {
  const { pair, deviceProof } = await makeDeviceProof("register", challenge);
  const deviceGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: new Uint8Array(32).fill(3),
    userId,
    approverDeviceId: deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion: 1,
  });
  return {
    pair,
    body: { response: {}, bundle: syncedBundle, deviceProof, recoveryPublicKey, deviceGrant },
  };
}

it("rejects missing, consumed, cross-account and invalid registration challenges", async () => {
  expect(await result(await call("/auth/register/verify", {}))).toStrictEqual({
    status: 400,
    body: { error: "CHALLENGE_MISSING" },
  });
  const headers = { Cookie: "veylo_challenge=challenge-token" };
  expect(await result(await call("/auth/register/verify", {}, "POST", headers))).toStrictEqual({
    status: 400,
    body: { error: "CHALLENGE_EXPIRED" },
  });
  accounts.consumeChallenge.mockResolvedValue({
    userId: crypto.randomUUID(),
    challenge: "challenge",
    deviceId,
  });
  const { body: baseBody } = await makeRegisterBody("challenge");
  const body = { ...baseBody, name: "browser" };
  expect((await call("/auth/register/verify", body, "POST", headers)).status).toBe(400);
  accounts.consumeChallenge.mockResolvedValue({ userId, challenge: "challenge", deviceId });
  for (const response of [null, [], "", false]) {
    expect(
      (await call("/auth/register/verify", { ...body, response }, "POST", headers)).status,
    ).toBe(400);
  }
  webauthn.verifyRegistrationResponse.mockRejectedValueOnce(new Error("signature"));
  expect(await result(await call("/auth/register/verify", body, "POST", headers))).toStrictEqual({
    status: 400,
    body: { error: "PASSKEY_INVALID" },
  });
  for (const verified of [{ verified: false }, { verified: true }]) {
    webauthn.verifyRegistrationResponse.mockResolvedValueOnce(verified);
    expect((await call("/auth/register/verify", body, "POST", headers)).status).toBe(400);
  }
  expect(accounts.register).not.toHaveBeenCalled();
});
it.for([
  {
    label: "minimal headers and no transports",
    transports: undefined,
    expectedTransports: [],
    userAgent: "",
    cookie: "veylo_challenge=x",
    expectedDeviceName: "OS不明 · ブラウザ不明",
    expectedPreviousSession: async () => ({}),
  },
  {
    label: "Chrome UA, internal transport, and prior session cookie",
    transports: ["internal"],
    expectedTransports: ["internal"],
    userAgent: chromeUserAgent,
    cookie: "veylo_challenge=x; veylo_session=older-registration-session",
    expectedDeviceName: "Windows · Chrome 142.0.0.0",
    expectedPreviousSession: async () => ({
      previousSessionHash: await tokenHash("older-registration-session"),
    }),
  },
])(
  "registers verified credentials and stores hashed tokens ($label)",
  async ({
    transports,
    expectedTransports,
    userAgent,
    cookie,
    expectedDeviceName,
    expectedPreviousSession,
  }) => {
    accounts.consumeChallenge.mockResolvedValue({ userId, challenge: "challenge", deviceId });
    webauthn.verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: {
          id: "credential-id",
          publicKey: new Uint8Array([251, 255]),
          counter: 0,
          transports,
        },
      },
    });
    const { pair, body } = await makeRegisterBody("challenge");
    const response = await call("/auth/register/verify", body, "POST", {
      Cookie: cookie,
      "User-Agent": userAgent,
    });
    expect(await result(response.clone())).toStrictEqual({
      status: 200,
      body: { userId, deviceId, approved: true, rpId: "localhost", encryptedDisplayName: null },
    });
    expect(accounts.register).toHaveBeenCalledWith(
      expect.objectContaining({
        bundle: syncedBundle,
        deviceId,
        recoveryPublicKey,
        deviceGrant: body.deviceGrant,
        name: expectedDeviceName,
        signPublicKey: pair.signPublicKey,
        encryptPublicKey: pair.encryptPublicKey,
        keyFingerprint: pair.fingerprint,
        credential: {
          id: "credential-id",
          publicKey: "-_8",
          counter: 0,
          transports: expectedTransports,
          deviceType: null,
          backedUp: false,
          name: "",
        },
        deviceHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
        sessionHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
        ...(await expectedPreviousSession()),
      }) as unknown,
    );
    expect(webauthn.verifyRegistrationResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedChallenge: "challenge",
        expectedOrigin: env.APP_ORIGIN,
        expectedRPID: env.RP_ID,
        requireUserVerification: true,
      }) as unknown,
    );
    expect(cookies()).toContain("veylo_session=");
    expect(cookies()).toContain("veylo_device=");
  },
);
