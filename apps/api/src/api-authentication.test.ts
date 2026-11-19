import { vi, expect, it } from "vitest";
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
import {
  registerFixtureHooks,
  accounts,
  webauthn,
  bundle,
  userId,
  deviceId,
  chromeUserAgent,
  session,
  files,
  call,
  result,
  cookies,
  authentication,
  authHeaders,
  authResponse,
} from "./api.fixture";
import { encryptedItem } from "../../../tests/fixtures/encrypted"; // Mock only external persistence and the authenticator; exercise real routing, schemas and hashing.
registerFixtureHooks();
it("binds spare credential registration to a recent approved passkey session", async () => {
  const existing = [{ id: "existing" }];
  accounts.passkeyIds.mockResolvedValue(existing);
  webauthn.generateRegistrationOptions.mockResolvedValue({ challenge: "new-credential" });
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: 0 },
    device: { status: "approved" },
  });
  expect((await call("/auth/passkeys/options", {})).status).toBe(403);
  expect(accounts.addChallenge).not.toHaveBeenCalled();
  expect((await call("/auth/passkeys/options", {})).status).toBe(200);
  expect(webauthn.generateRegistrationOptions).toHaveBeenCalledWith(
    expect.objectContaining({ excludeCredentials: existing }) as unknown,
  );
  expect(accounts.addChallenge).toHaveBeenCalledWith(
    expect.objectContaining({ purpose: "add-passkey", userId, sessionId: session.id }) as unknown,
  );
});
it("adds a spare credential only when the registration challenge belongs to this account and session", async () => {
  const path = "/auth/passkeys/verify";
  accounts.consumeChallenge
    .mockResolvedValueOnce({ userId, sessionId: "somewhere else" })
    .mockResolvedValueOnce({ userId: crypto.randomUUID(), sessionId: session.id })
    .mockResolvedValue({ userId, sessionId: session.id, challenge: "new-credential" });
  expect((await call(path, {}, "POST", authHeaders)).status).toBe(400);
  expect((await call(path, {}, "POST", authHeaders)).status).toBe(400);
  expect(webauthn.verifyRegistrationResponse).not.toHaveBeenCalled();
  webauthn.verifyRegistrationResponse.mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: { id: "spare", publicKey: new Uint8Array([251, 255]), counter: 0 },
    },
  });
  accounts.addPasskey.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await call(path, {}, "POST", authHeaders)).status).toBe(201);
  expect(accounts.addPasskey).toHaveBeenCalledExactlyOnceWith(userId, {
    id: "spare",
    publicKey: "-_8",
    counter: 0,
    transports: [],
  });
  expect(await result(await call(path, {}, "POST", authHeaders))).toEqual({
    status: 409,
    body: { error: "PASSKEY_EXISTS" },
  });
  expect(accounts.register).not.toHaveBeenCalled();
  expect(accounts.startSession).not.toHaveBeenCalled();
});
it("binds reauthentication challenges to both the current account and session", async () => {
  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "challenge" });
  expect((await call("/auth/reauth/options", {})).status).toBe(200);
  expect(accounts.addChallenge).toHaveBeenCalledWith(
    expect.objectContaining({ purpose: "reauth", userId, sessionId: session.id }) as unknown,
  );
  expect((await call("/auth/login/options", {})).status).toBe(200);
  expect(accounts.addChallenge).toHaveBeenLastCalledWith(
    expect.objectContaining({ purpose: "login", userId: null, sessionId: null }) as unknown,
  );
});
it.each(["login", "reauth"])(
  "rejects invalid discoverable user handles during %s without side effects",
  async (purpose) => {
    authentication();
    for (const response of [
      undefined,
      null,
      {},
      { userHandle: null },
      { userHandle: 123 },
      { userHandle: "" },
      { userHandle: userId },
      { userHandle: btoa(crypto.randomUUID()) },
      { userHandle: `${btoa(userId)}=` },
      { userHandle: ` ${btoa(userId)}` },
    ]) {
      expect(
        await result(
          await call(`/auth/${purpose}/verify`, { ...authResponse, response }, "POST", authHeaders),
        ),
      ).toEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });
    }
    expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled();
    expect(accounts.advanceCounter).not.toHaveBeenCalled();
    expect(accounts.reauthenticate).not.toHaveBeenCalled();
    expect(accounts.startSession).not.toHaveBeenCalled();
    expect(accounts.removeSession).not.toHaveBeenCalled();
    expect(accounts.addDevice).not.toHaveBeenCalled();
    expect(cookies()).not.toContain("veylo_session=");
    expect(cookies()).not.toContain("veylo_device=");
  },
);
it("rejects absent credentials, invalid signatures and failed counter compare-and-swap", async () => {
  authentication();
  accounts.passkey.mockImplementationOnce(async () => {});
  expect((await call("/auth/login/verify", authResponse, "POST", authHeaders)).status).toBe(400);
  webauthn.verifyAuthenticationResponse.mockRejectedValueOnce(new Error("signature"));
  expect(await result(await call("/auth/login/verify", authResponse, "POST", authHeaders))).toEqual(
    { status: 400, body: { error: "PASSKEY_INVALID" } },
  );
  webauthn.verifyAuthenticationResponse.mockResolvedValueOnce({ verified: false });
  expect((await call("/auth/login/verify", authResponse, "POST", authHeaders)).status).toBe(400);
  accounts.advanceCounter.mockImplementationOnce(async () => {});
  expect(await result(await call("/auth/login/verify", authResponse, "POST", authHeaders))).toEqual(
    { status: 409, body: { error: "AUTH_RETRY" } },
  );
  expect(accounts.startSession).not.toHaveBeenCalled();
});
it("refuses reauthentication with another account or session and updates only the bound session", async () => {
  authentication();
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId: crypto.randomUUID(),
    sessionId: session.id,
  });
  expect((await call("/auth/reauth/verify", authResponse, "POST", authHeaders)).status).toBe(400);
  accounts.consumeChallenge.mockResolvedValueOnce({ userId, sessionId: "other-session" });
  expect((await call("/auth/reauth/verify", authResponse, "POST", authHeaders)).status).toBe(400);
  expect(
    await result(await call("/auth/reauth/verify", authResponse, "POST", authHeaders)),
  ).toEqual({ status: 200, body: { ok: true } });
  expect(accounts.reauthenticate).toHaveBeenCalledWith(session.id);
  expect(accounts.startSession).not.toHaveBeenCalled();
});
it("replaces the previous session for known approved devices", async () => {
  authentication();
  accounts.deviceByToken.mockResolvedValue({ id: deviceId, status: "approved" });
  expect(await result(await call("/auth/login/verify", authResponse, "POST", authHeaders))).toEqual(
    { status: 200, body: { userId, deviceId, approved: true } },
  );
  expect(accounts.advanceCounter).toHaveBeenCalledWith("credential-id", 1, 2);
  expect(webauthn.verifyAuthenticationResponse).toHaveBeenCalledWith(
    expect.objectContaining({
      credential: {
        id: "credential-id",
        publicKey: new Uint8Array([251, 255]),
        counter: 1,
        transports: ["internal"],
      },
      requireUserVerification: true,
    }) as unknown,
  );
  expect(accounts.removeSession).toHaveBeenCalledWith(
    expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
  );
  expect(accounts.startSession).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      deviceId,
      id: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    }) as unknown,
  );
  expect(accounts.startSession).toHaveBeenCalledTimes(1);
});
it("allows a revoked browser to log in as a new pending device without restoring its approval", async () => {
  authentication();
  const replacement = crypto.randomUUID();
  accounts.deviceByToken.mockResolvedValue({ id: deviceId, status: "revoked" });
  accounts.addDevice.mockResolvedValue({ id: replacement, status: "pending" });
  expect(await result(await call("/auth/login/verify", authResponse, "POST", authHeaders))).toEqual(
    { status: 200, body: { userId, deviceId: replacement, approved: false } },
  );
  expect(accounts.addDevice).toHaveBeenCalledWith(
    expect.objectContaining({ userId, status: "pending" }) as unknown,
  );
  expect(accounts.startSession).toHaveBeenCalledWith(
    expect.objectContaining({ deviceId: replacement }) as unknown,
  );
  expect(accounts.changeDevice).not.toHaveBeenCalled();
  expect(cookies()).toMatch(/veylo_device=[A-Za-z0-9_-]{43}/);
});
it("creates pending devices when no cookie is present and fails if persistence cannot create one", async () => {
  authentication();
  accounts.addDevice
    .mockResolvedValueOnce({ id: deviceId, status: "pending" })
    .mockImplementationOnce(async () => {});
  const response = await call("/auth/login/verify", authResponse, "POST", {
    Cookie: "veylo_challenge=x",
    "User-Agent": chromeUserAgent,
  });
  expect(await result(response.clone())).toEqual({
    status: 200,
    body: { userId, deviceId, approved: false },
  });
  expect(cookies()).toContain("veylo_device=");
  expect(accounts.addDevice).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      status: "pending",
      name: "Windows · Chrome 142.0.0.0",
      tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    }) as unknown,
  );
  expect(accounts.removeSession).not.toHaveBeenCalled();
  expect((await call("/auth/login/verify", authResponse, "POST", authHeaders)).status).toBe(500);
  expect(accounts.addDevice).toHaveBeenLastCalledWith(
    expect.objectContaining({ name: "OS不明 · ブラウザ不明" }) as unknown,
  );
});
it.each(["SESSION_EXPIRED", "REAUTH_REQUIRED"])(
  "reports %s when authorization expires before attachment storage",
  async (error) => {
    const item = encryptedItem({ vaultId: bundle.vaults[0].id });
    const asset = {
      id: item.id,
      vaultId: item.vaultId,
      keyVersion: 1,
      wrappedKey: item.wrappedKey,
      content: item.content,
    };
    accounts.assertAuthorized.mockRejectedValueOnce(new Error(error));
    expect(await result(await call(`/files/${asset.id}`, asset, "PUT"))).toEqual({
      status: error === "SESSION_EXPIRED" ? 401 : 403,
      body: { error },
    });
    expect(files.put).not.toHaveBeenCalled();
  },
);
it("accepts an identical concurrently registered attachment and preserves its R2 object", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  const objectKey = `${userId}/${item.id}`;
  accounts.attachment.mockResolvedValue({ vaultId: item.vaultId, objectKey });
  accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
  files.get.mockResolvedValue({ text: async () => JSON.stringify(asset) });
  expect((await call(`/files/${item.id}`, asset, "PUT")).status).toBe(200);
  expect(files.put).not.toHaveBeenCalled();
  expect(files.delete).not.toHaveBeenCalled();
});
