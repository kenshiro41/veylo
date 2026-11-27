import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import {
  currentDb,
  initial,
  passkey,
  password,
  registerFixtureHooks,
} from "@/application/account/vault-auth.fixture";
import { commitDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  addPasskey,
  checkApproval,
  closeAccountStore,
  connect,
  createSyncedVault,
  lockVault,
  migrateToPasskey,
  openVault,
  report,
  revokePasskey,
  syncNow,
  useVault,
} from "@/application/vault.client";
import {
  derivePasskeyKey,
  deriveRecoveryPublicKey,
  enablePasskeyAccess,
  generateDeviceKeyPair,
  generateRecoveryKey,
  verifyRecoverySignature,
} from "@veylo/crypto";
import {
  type KeyBundle,
  type Session,
  type SyncEvent,
  mutationSchema,
  keyBundleSchema,
  recoveryRegistrationTranscript,
} from "@veylo/shared";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody } from "../../../../../tests/fixtures/http";
import { testSession } from "../../../../../tests/fixtures/session";

registerFixtureHooks();
it("shows a retry message when the browser cancels the WebAuthn ceremony", () => {
  report(new Error("Authentication timed out", { cause: new DOMException("", "NotAllowedError") }));
  expect(useVault.getState().error).toContain("パスキーを選び直して再試行してください");
});
const primary = "registration-response";
const prf = (id = primary, bytes = 32) => ({
  id,
  clientExtensionResults: { prf: { results: { first: new Uint8Array(bytes).buffer } } },
});
const options = {
  challenge: "challenge",
  rp: { name: "Veylo" },
  user: { id: "user", name: "user", displayName: "user" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  deviceId: crypto.randomUUID(),
};
function server(initialSession: Session) {
  let state = initialSession;
  let bundle: KeyBundle = initial.bundle;
  let version = 1;
  const events: SyncEvent[] = [];
  const handlers = new Map<string, (init?: RequestInit) => Response>([
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    [
      "/api/auth/register/verify",
      (init) => {
        bundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
        state = { ...state, userId: bundle.id };
        return Response.json(state);
      },
    ],
    ["/api/auth/login/verify", () => Response.json(state)],
    ["/api/me", () => Response.json(state)],
    ["/api/workspaces", () => Response.json([])],
    [
      "/api/keys",
      (init) => {
        if (init?.method !== "POST") return Response.json({ bundle, version });
        const body = jsonBody(init);
        expect(body).not.toHaveProperty("recoveryPublicKey");
        bundle = v.parse(keyBundleSchema, body.bundle);
        return Response.json({ version: ++version });
      },
    ],
    [
      "/api/account/recovery-key/options",
      () => Response.json({ challenge: "rec-migrate-ch", deviceId: state.deviceId }),
    ],
    [
      "/api/account/recovery-key/verify",
      () => {
        state = { ...state, hasRecoveryKey: true };
        return Response.json({ ok: true });
      },
    ],
    [
      "/api/auth/passkeys/verify",
      (init) => {
        bundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
        return Response.json({ version: ++version });
      },
    ],
    [
      "/api/sync",
      (init) => {
        const mutation = v.parse(mutationSchema, jsonBody(init));
        const event = {
          item: mutation.item,
          mutationId: mutation.id,
          cursor: events.length + 1,
          version: 1,
        };
        events.push(event);
        return Response.json(event);
      },
    ],
  ]);
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/options")) return Response.json(options);
    if (path.endsWith("/revoke")) return Response.json({ ok: true });
    return handlers.get(path)?.(init) ?? syncPullResponse(path, events);
  });
  vi.stubGlobal("fetch", fetch);
  return {
    fetch,
    keys: (next: KeyBundle) => {
      bundle = next;
    },
    approve: () => {
      state = { ...state, approved: true };
    },
  };
}
async function migrated() {
  return enablePasskeyAccess(
    initial.bundle,
    initial.recoveryKey,
    {
      id: primary,
      key: await derivePasskeyKey(new Uint8Array(32), primary),
    },
    initial.keys,
  );
}

it("keeps one verified PRF result during an interrupted keys download and never transmits it", async () => {
  const cloud = server(testSession());
  cloud.keys(await migrated());
  await lockVault();
  passkey.authentication.mockResolvedValueOnce(prf());
  const normal = cloud.fetch.getMockImplementation();
  cloud.fetch.mockImplementationOnce(
    (...args) => normal?.(...args) ?? Promise.reject(new Error("options")),
  );
  cloud.fetch.mockImplementationOnce(
    (...args) => normal?.(...args) ?? Promise.reject(new Error("verification")),
  );
  cloud.fetch.mockRejectedValueOnce(new TypeError("connection interrupted"));
  await expect(connect("login")).rejects.toThrow("connection interrupted");
  expect(useVault.getState().phase).toBe("locked");
  await connect("login");
  expect(useVault.getState().phase).toBe("open");
  expect(passkey.authentication).toHaveBeenCalledOnce();
  const sent = cloud.fetch.mock.calls.find(([path]) => path === "/api/auth/login/verify");
  expect(jsonBody(sent?.[1])).toEqual({
    response: { id: primary, clientExtensionResults: {} },
    deviceProof: expect.objectContaining({ deviceId: options.deviceId }) as unknown,
  });
});

it.each([false, true])(
  "keeps approval distinct from release of keys when a lock intervenes: %s",
  async (locked) => {
    const cloud = server(testSession(false));
    cloud.keys(await migrated());
    await lockVault();
    passkey.authentication.mockResolvedValueOnce(prf());
    await connect("login");
    expect(cloud.fetch.mock.calls.some(([path]) => path === "/api/keys")).toBe(false);
    if (locked) await lockVault();
    cloud.approve();
    await checkApproval();
    expect(useVault.getState().phase).toBe(locked ? "locked" : "open");
    expect(passkey.authentication).toHaveBeenCalledOnce();
  },
);

it("leaves the active vault locked when a valid assertion returns an invalid PRF length", async () => {
  const cloud = server(testSession());
  cloud.keys(await migrated());
  await lockVault();
  const assertion = prf(primary, 31);
  new Uint8Array(assertion.clientExtensionResults.prf.results.first).fill(4);
  passkey.authentication.mockResolvedValueOnce(assertion);
  await expect(connect("login")).rejects.toThrow("鍵共有がまだありません");
  expect(useVault.getState()).toMatchObject({ phase: "locked", session: { approved: true } });
  expect(
    new Uint8Array(assertion.clientExtensionResults.prf.results.first).every((n) => n === 0),
  ).toBe(true);
  await expect(openVault(password, false, true)).rejects.toThrow("パスキーまたは復旧キー");
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().phase).toBe("open");
});

it("migrates with or without PRF, adds spare credentials seamlessly, and cleans up on revocation", async () => {
  const session = testSession();
  const cloud = server(session);
  useVault.setState({ session });
  await syncNow();
  await migrateToPasskey(initial.recoveryKey);
  expect((await currentDb().bundle())?.kdf).toBeNull();
  expect((await currentDb().bundle())?.passkeyAccess?.credentials).toEqual([]);
  passkey.authentication.mockResolvedValueOnce(prf());
  await migrateToPasskey(initial.recoveryKey);
  expect((await currentDb().bundle())?.passkeyAccess?.credentials.map(({ id }) => id)).toEqual([
    primary,
  ]);
  passkey.registration.mockResolvedValueOnce({ id: "spare", clientExtensionResults: {} });
  passkey.authentication.mockResolvedValueOnce(prf()).mockResolvedValueOnce(prf("spare"));
  await addPasskey(undefined, "Backup");
  expect((await currentDb().bundle())?.passkeyAccess?.credentials.map(({ id }) => id)).toEqual([
    primary,
    "spare",
  ]);
  await revokePasskey(primary);
  expect(useVault.getState()).toMatchObject({ phase: "locked", session: null });
  expect(
    cloud.fetch.mock.calls.some(([path]) => path === `/api/auth/passkeys/${primary}/revoke`),
  ).toBe(true);
});

it("enables sync on an existing local vault only after matching the newly registered credential", async () => {
  const cloud = server(testSession());
  await expect(connect("register")).rejects.toThrow("復旧キー");
  passkey.authentication.mockResolvedValueOnce(prf("different"));
  await expect(connect("register", initial.recoveryKey)).rejects.toThrow(
    "解除用の応答を取得できません",
  );
  expect(cloud.fetch.mock.calls.some(([path]) => path === "/api/auth/register/verify")).toBe(false);
  passkey.authentication.mockResolvedValueOnce(prf());
  await connect("register", initial.recoveryKey);
  expect((await currentDb().bundle())?.passkeyAccess?.credentials).toHaveLength(1);
});

it("creates a new synced vault without storing a password wrapper", async () => {
  server(testSession());
  await lockVault();
  await currentDb().meta.clear();
  closeAccountStore();
  useVault.setState({ phase: "setup", bundle: undefined, accountId: undefined });
  const recovery = generateRecoveryKey();
  passkey.authentication.mockResolvedValueOnce(prf());
  await createSyncedVault(recovery);
  await syncNow();
  expect(useVault.getState()).toMatchObject({ phase: "open", session: { approved: true } });
  expect((await currentDb().bundle())?.kdf).toBeNull();
});

it("registers the recovery public key without deadlocking Web Locks and retries safely after partial failure or conflict", async () => {
  const session = { ...testSession(), userId: initial.bundle.id, hasRecoveryKey: false };
  const cloud = server(session);
  const pair = await generateDeviceKeyPair(session.deviceId);
  await commitDeviceIdentity(currentDb(), pair);
  useVault.setState({ session });
  await syncNow();

  // 1) Partial failure: /api/keys commits the migrated bundle, then recovery-key/verify fails with network error.
  const baseFetch = cloud.fetch.getMockImplementation();
  let failVerifyOnce = true;
  cloud.fetch.mockImplementation((input, init) => {
    if (input === "/api/account/recovery-key/verify" && failVerifyOnce) {
      failVerifyOnce = false;
      return Promise.reject(new TypeError("recovery network failure"));
    }
    return baseFetch ? baseFetch(input, init) : Promise.reject(new Error("missing handler"));
  });
  passkey.authentication.mockResolvedValueOnce(prf());
  await expect(migrateToPasskey(initial.recoveryKey)).rejects.toThrow("recovery network failure");
  expect((await currentDb().bundle())?.passkeyAccess?.credentials.map(({ id }) => id)).toEqual([
    primary,
  ]);
  expect(useVault.getState().session?.hasRecoveryKey).toBe(false);

  // 2) Retry with the same credential must NOT skip recovery registration, and must release Web Locks for follow-up session calls.
  passkey.authentication.mockResolvedValueOnce(prf());
  await migrateToPasskey(initial.recoveryKey);
  expect(useVault.getState().session?.hasRecoveryKey).toBe(true);
  const verifyCall = cloud.fetch.mock.calls.findLast(
    ([path]) => path === "/api/account/recovery-key/verify",
  );
  expect(verifyCall).toBeDefined();
  const payload = jsonBody(verifyCall?.[1]);
  const expectedPub = await deriveRecoveryPublicKey(initial.recoveryKey, session.userId);
  expect(payload.recoveryPublicKey).toBe(expectedPub);
  expect(
    await verifyRecoverySignature(
      String(payload.recoveryPublicKey),
      String(payload.recoverySignature),
      recoveryRegistrationTranscript({
        challenge: "rec-migrate-ch",
        userId: session.userId,
        deviceId: session.deviceId,
        recoveryPublicKey: String(payload.recoveryPublicKey),
      }),
    ),
  ).toBe(true);

  // Subsequent session operation using the same Web Lock completes without deadlock.
  await checkApproval();

  // 3) 409 conflict is accepted only when refreshed session confirms hasRecoveryKey === true for the same user.
  useVault.setState({ session: { ...session, hasRecoveryKey: false } });
  let conflictMode: "registered" | "unregistered" = "unregistered";
  cloud.fetch.mockImplementation((input, init) => {
    if (input === "/api/account/recovery-key/verify") {
      return Promise.resolve(Response.json({ error: "KEY_CONFLICT" }, { status: 409 }));
    }
    if (input === "/api/me") {
      return Promise.resolve(
        Response.json({ ...session, hasRecoveryKey: conflictMode === "registered" }),
      );
    }
    return baseFetch ? baseFetch(input, init) : Promise.reject(new Error("missing handler"));
  });
  passkey.authentication.mockResolvedValueOnce(prf());
  await expect(migrateToPasskey(initial.recoveryKey)).rejects.toThrow("KEY_CONFLICT");
  expect(useVault.getState().session?.hasRecoveryKey).toBe(false);

  conflictMode = "registered";
  passkey.authentication.mockResolvedValueOnce(prf());
  await migrateToPasskey(initial.recoveryKey);
  expect(useVault.getState().session?.hasRecoveryKey).toBe(true);
});
