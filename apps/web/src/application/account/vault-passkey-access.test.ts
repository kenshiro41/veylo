import * as v from "valibot";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { requireValue } from "../../../../../tests/fixtures/required";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import {
  currentDb,
  initial,
  passkey,
  registerFixtureHooks,
} from "@/application/account/vault-auth.fixture";
import {
  addPasskey,
  checkApproval,
  closeAccountStore,
  connect,
  createSyncedVault,
  lockVault,
  migrateToPasskey,
  openVault,
  revokePasskey,
  syncNow,
  useVault,
} from "@/application/vault.client";
import {
  type ChallengeView,
  TurnstileCoordinator,
} from "@/ui/account/turnstile-coordinator.client";
import { setTurnstileHandler, TurnstileWaitError } from "@veylo/api-client";
import {
  derivePasskeyKey,
  deriveRecoveryPublicKey,
  enableDeviceKeyAccess,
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
import { LocalStore } from "@veylo/storage";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody, routeFetch, type FetchRouteHandler } from "../../../../../tests/fixtures/http";
import { testSession } from "../../../../../tests/fixtures/session";

registerFixtureHooks();
const primary = "registration-response";
const prf = (id = primary, bytes = 32) => ({
  id,
  clientExtensionResults: { prf: { results: { first: new Uint8Array(bytes).buffer } } },
});
const options = {
  challenge: "challenge",
  expiresInMs: 300000,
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
        state = { ...state, userId: bundle.id, deviceId: options.deviceId };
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
    if (path === "/api/account/recovery-key/options") {
      return state.hasRecoveryKey
        ? Response.json({ error: "KEY_CONFLICT" }, { status: 409 })
        : Response.json({ challenge: "rec-migrate-ch", deviceId: state.deviceId });
    }
    if (path === "/api/auth/reauth/options") {
      return Response.json({ ...options, deviceId: state.deviceId });
    }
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
  const res = await enableDeviceKeyAccess(initial.bundle, initial.recoveryKey, initial.keys, {
    id: primary,
    key: await derivePasskeyKey(new Uint8Array(32), primary),
  });
  res.vakBytes.fill(0);
  return res.bundle;
}

type CloudServer = ReturnType<typeof server>;

function interruptThirdRequest(cloud: CloudServer, error: Error) {
  const normal = cloud.fetch.getMockImplementation();
  cloud.fetch.mockImplementationOnce(
    (...args) => normal?.(...args) ?? Promise.reject(new Error("options")),
  );
  cloud.fetch.mockImplementationOnce(
    (...args) => normal?.(...args) ?? Promise.reject(new Error("verification")),
  );
  cloud.fetch.mockRejectedValueOnce(error);
}

function interceptCloudRoutes(
  cloud: CloudServer,
  buildRoutes: (
    normal: NonNullable<ReturnType<CloudServer["fetch"]["getMockImplementation"]>>,
  ) => Record<string, FetchRouteHandler>,
) {
  const normal = requireValue(cloud.fetch.getMockImplementation());
  const routed = routeFetch(buildRoutes(normal), (path, init) => normal(path, init));
  cloud.fetch.mockImplementation((path, init) => routed(path, init));
}

function interceptRegisterVerify(
  cloud: CloudServer,
  onRegisterVerify: (
    normal: NonNullable<ReturnType<CloudServer["fetch"]["getMockImplementation"]>>,
    path: string,
    init?: RequestInit,
  ) => Promise<Response>,
) {
  interceptCloudRoutes(cloud, (normal) => ({
    "/api/auth/register/verify": (path, init) => onRegisterVerify(normal, path, init),
  }));
}

function interceptTurnstileRegistration(cloud: CloudServer, isClearancePreserved: () => boolean) {
  let verifyAttempts = 0;
  interceptCloudRoutes(cloud, (normal) => ({
    "/api/turnstile/verify": () => Response.json({ ok: true }),
    "/api/auth/register/verify": (path, init) => {
      verifyAttempts++;
      return isClearancePreserved()
        ? normal(path, init)
        : Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "test" }, { status: 403 });
    },
  }));
  return () => verifyAttempts;
}

function interceptRecoveryVerifyFailure(cloud: CloudServer, shouldFail: () => boolean) {
  interceptCloudRoutes(cloud, (normal) => ({
    "/api/account/recovery-key/verify": (path, init) => {
      if (shouldFail()) throw new TypeError("recovery network failure");
      return normal(path, init);
    },
  }));
}

function interceptLostRecoveryCommit(cloud: CloudServer) {
  interceptCloudRoutes(cloud, (normal) => {
    let meHandler: FetchRouteHandler = (path, init) => normal(path, init);
    const verify = vi
      .fn<FetchRouteHandler>((path, init) => normal(path, init))
      .mockImplementationOnce(async (path, init) => {
        await normal(path, init);
        meHandler = vi
          .fn<FetchRouteHandler>((mePath, meInit) => normal(mePath, meInit))
          .mockRejectedValueOnce(new TypeError("session refresh lost"));
        throw new TypeError("response lost after commit");
      });
    return {
      "/api/account/recovery-key/verify": (path, init) => verify(path, init),
      "/api/me": (path, init) => meHandler(path, init),
    };
  });
}

function interceptSessionExpiryAfterRecoveryVerify(cloud: CloudServer) {
  interceptCloudRoutes(cloud, (normal) => {
    let meHandler: FetchRouteHandler = (path, init) => normal(path, init);
    return {
      "/api/me": (path, init) => meHandler(path, init),
      "/api/account/recovery-key/verify": async (path, init) => {
        const result = await normal(path, init);
        meHandler = () => Response.json({ error: "SESSION_EXPIRED" }, { status: 401 });
        return result;
      },
    };
  });
}

function countPostKeysCalls(cloud: CloudServer) {
  return cloud.fetch.mock.calls.filter(
    ([path, init]) => path === "/api/keys" && init?.method === "POST",
  ).length;
}

it("keeps one verified PRF result during an interrupted keys download and never transmits it", async () => {
  const cloud = server(testSession());
  cloud.keys(await migrated());
  await lockVault();
  passkey.authentication.mockResolvedValueOnce(prf());
  interruptThirdRequest(cloud, new TypeError("connection interrupted"));
  await expect(connect("login")).rejects.toThrow("connection interrupted");
  expect(useVault.getState().phase).toBe("locked");
  await connect("login");
  expect(useVault.getState().phase).toBe("open");
  expect(passkey.authentication).toHaveBeenCalledTimes(1);
  const sent = cloud.fetch.mock.calls.find(([path]) => path === "/api/auth/login/verify");
  expect(jsonBody(sent?.[1])).toStrictEqual({
    response: { id: primary, clientExtensionResults: {} },
    deviceProof: expect.objectContaining({ deviceId: options.deviceId }) as unknown,
  });
});

it("releases keys on approval when the vault was not locked in between", async () => {
  const cloud = server(testSession(false));
  cloud.keys(await migrated());
  await lockVault();
  passkey.authentication.mockResolvedValueOnce(prf());
  await connect("login");
  expect(cloud.fetch.mock.calls.some(([path]) => path === "/api/keys")).toBe(false);
  cloud.approve();
  await checkApproval();
  expect(useVault.getState().phase).toBe("open");
  expect(passkey.authentication).toHaveBeenCalledTimes(1);
});

it("keeps approval distinct from release of keys when a lock intervenes", async () => {
  const cloud = server(testSession(false));
  cloud.keys(await migrated());
  await lockVault();
  passkey.authentication.mockResolvedValueOnce(prf());
  await connect("login");
  expect(cloud.fetch.mock.calls.some(([path]) => path === "/api/keys")).toBe(false);
  await lockVault();
  cloud.approve();
  await checkApproval();
  expect(useVault.getState().phase).toBe("locked");
  expect(passkey.authentication).toHaveBeenCalledTimes(1);
});

it("leaves the active vault locked when a valid assertion returns an invalid PRF length", async () => {
  const cloud = server(testSession());
  cloud.keys(await migrated());
  await lockVault();
  const assertion = prf(primary, 31);
  new Uint8Array(assertion.clientExtensionResults.prf.results.first).fill(4);
  passkey.authentication.mockResolvedValueOnce(assertion);
  await expect(connect("login")).rejects.toThrow("この端末の鍵共有データがありません");
  expect(useVault.getState()).toMatchObject({ phase: "locked", session: { approved: true } });
  expect(
    new Uint8Array(assertion.clientExtensionResults.prf.results.first).every((n) => n === 0),
  ).toBe(true);
  await openVault(initial.recoveryKey);
  expect(useVault.getState().phase).toBe("open");
});

it("migrates with or without PRF, adds spare credentials seamlessly, and cleans up on revocation", async () => {
  const session = testSession();
  const cloud = server(session);
  useVault.setState({ session });
  await syncNow();
  await migrateToPasskey(initial.recoveryKey);
  expect((await currentDb().bundle())?.kdf).toBeNull();
  expect((await currentDb().bundle())?.passkeyAccess?.credentials).toStrictEqual([]);
  passkey.authentication.mockResolvedValueOnce(prf());
  await migrateToPasskey(initial.recoveryKey);
  expect(
    (await currentDb().bundle())?.passkeyAccess?.credentials.map(({ id }) => id),
  ).toStrictEqual([primary]);
  passkey.registration.mockResolvedValueOnce({ id: "spare", clientExtensionResults: {} });
  passkey.authentication.mockResolvedValueOnce(prf()).mockResolvedValueOnce(prf("spare"));
  await addPasskey(undefined, "Backup");
  expect(
    (await currentDb().bundle())?.passkeyAccess?.credentials.map(({ id }) => id),
  ).toStrictEqual([primary, "spare"]);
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
  const recovery = await prepareNewRegistration();
  await createSyncedVault(recovery);
  await syncNow();
  expect(useVault.getState()).toMatchObject({ phase: "open", session: { approved: true } });
  expect((await currentDb().bundle())?.kdf).toBeNull();
});

async function prepareNewRegistration() {
  await lockVault();
  await currentDb().meta.clear();
  closeAccountStore();
  useVault.setState({ phase: "setup", bundle: undefined, accountId: undefined });
  passkey.authentication.mockResolvedValueOnce(prf());
  return generateRecoveryKey();
}

it("reports a server-expired WebAuthn challenge as unregistered without creating a second credential", async () => {
  const recovery = await prepareNewRegistration();
  const cloud = server(testSession());
  interceptRegisterVerify(cloud, async () =>
    Response.json({ error: "CHALLENGE_EXPIRED" }, { status: 400 }),
  );
  await expect(createSyncedVault(recovery)).rejects.toMatchObject({ outcome: "unregistered" });
  expect(passkey.registration).toHaveBeenCalledTimes(1);
  expect(useVault.getState().phase).toBe("setup");
});

it("reports an unknown outcome when a lost registration response was not committed on the server", async () => {
  const recovery = await prepareNewRegistration();
  const cloud = server(testSession());
  interceptRegisterVerify(cloud, async () => {
    throw new TypeError("response lost");
  });
  await expect(createSyncedVault(recovery)).rejects.toMatchObject({ outcome: "unknown" });
  expect(useVault.getState().phase).toBe("setup");
  expect(passkey.registration).toHaveBeenCalledTimes(1);
});

it("reconciles a lost registration response when the server committed the matching session", async () => {
  const recovery = await prepareNewRegistration();
  const cloud = server(testSession());
  interceptRegisterVerify(cloud, async (normal, path, init) => {
    await normal(path, init);
    throw new TypeError("response lost");
  });
  await createSyncedVault(recovery);
  expect(useVault.getState().phase).toBe("open");
  expect(passkey.registration).toHaveBeenCalledTimes(1);
});

it("distinguishes a confirmed server registration from a failed local persistence", async () => {
  const recovery = await prepareNewRegistration();
  const cloud = server(testSession());
  vi.spyOn(LocalStore.prototype, "save").mockRejectedValueOnce(new Error("storage unavailable"));
  await expect(createSyncedVault(recovery)).rejects.toMatchObject({ outcome: "registered" });
  expect(passkey.registration).toHaveBeenCalledTimes(1);
  expect(useVault.getState().phase).toBe("setup");
  const verify = cloud.fetch.mock.calls.find(([path]) => path === "/api/auth/register/verify");
  const bundle = v.parse(keyBundleSchema, jsonBody(verify?.[1]).bundle);
  const session = await cloud.fetch("/api/me");
  expect(await session.json()).toMatchObject({ userId: bundle.id, approved: true });
});

it("abandoning a rejected registration verification does not restart the ceremony", async () => {
  const recovery = await prepareNewRegistration();
  const cloud = server(testSession());
  interceptRegisterVerify(cloud, async () =>
    Response.json({ error: "TURNSTILE_REQUIRED", sitekey: "test" }, { status: 403 }),
  );
  const removeHandler = setTurnstileHandler(async () => {
    throw new TurnstileWaitError("安全確認を中止しました");
  });
  onTestFinished(() => removeHandler());
  await expect(createSyncedVault(recovery)).rejects.toMatchObject({ outcome: "unregistered" });
  expect(passkey.registration).toHaveBeenCalledTimes(1);
  const attempts = cloud.fetch.mock.calls.filter(([path]) => path === "/api/auth/register/verify");
  expect(attempts).toHaveLength(1);
  expect(useVault.getState().phase).toBe("setup");
});

it.for([-600000, 600000])(
  "registers an existing vault regardless of a wall-clock offset: %i",
  async (offset) => {
    server(testSession());
    passkey.authentication.mockResolvedValueOnce(prf());
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + offset);
    await connect("register", initial.recoveryKey);
    expect((await currentDb().bundle())?.passkeyAccess?.credentials).toHaveLength(1);
    expect(passkey.registration).toHaveBeenCalledTimes(1);
  },
);

it.for([-600000, 600000])(
  "registers a new vault despite wall-clock skew and a clock change during its ceremony: %i",
  async (offset) => {
    const recovery = await prepareNewRegistration();
    server(testSession());
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + offset);
    passkey.registration.mockImplementationOnce(async () => {
      clock.mockReturnValue(now - offset);
      return { id: primary, clientExtensionResults: {} };
    });
    await createSyncedVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(passkey.registration).toHaveBeenCalledTimes(1);
  },
);

function createCoordinatorFixture() {
  let current: ChallengeView | undefined;
  const coordinator = new TurnstileCoordinator((next) => {
    current = next;
  });
  const activeChallenge = () => {
    if (current?.kind !== "active") throw new Error("expected active challenge");
    return current.challenge;
  };
  return { coordinator, view: () => current, activeChallenge };
}

it("pauses for manual retry without looping when clearance is not preserved after Turnstile verify", async () => {
  const recovery = await prepareNewRegistration();
  const cloud = server(testSession());
  let clearancePreserved = false;
  const getVerifyAttempts = interceptTurnstileRegistration(cloud, () => clearancePreserved);
  const { coordinator, view, activeChallenge } = createCoordinatorFixture();
  const removeHandler = setTurnstileHandler(coordinator.wait);
  onTestFinished(() => {
    coordinator.dispose();
    removeHandler();
  });
  const pending = createSyncedVault(recovery);
  await vi.waitFor(() => expect(view()?.kind).toBe("active"));
  activeChallenge().submit("token-1");
  await vi.waitFor(() => expect(view()?.kind).toBe("retry"));
  expect(getVerifyAttempts()).toBe(2);
  expect(passkey.registration).toHaveBeenCalledTimes(1);
  clearancePreserved = true;
  coordinator.retry();
  await vi.waitFor(() => expect(view()?.kind).toBe("active"));
  activeChallenge().submit("token-2");
  await pending;
  expect(getVerifyAttempts()).toBe(3);
  expect(passkey.registration).toHaveBeenCalledTimes(1);
  expect(useVault.getState().phase).toBe("open");
});

it("allows abandoning a paused registration after clearance is not preserved", async () => {
  const recovery = await prepareNewRegistration();
  const cloud = server(testSession());
  const getVerifyAttempts = interceptTurnstileRegistration(cloud, () => false);
  const { coordinator, view, activeChallenge } = createCoordinatorFixture();
  const removeHandler = setTurnstileHandler(coordinator.wait);
  onTestFinished(() => {
    coordinator.dispose();
    removeHandler();
  });
  const pending = expect(createSyncedVault(recovery)).rejects.toMatchObject({
    outcome: "unregistered",
  });
  await vi.waitFor(() => expect(view()?.kind).toBe("active"));
  activeChallenge().submit("token-1");
  await vi.waitFor(() => expect(view()?.kind).toBe("retry"));
  expect(getVerifyAttempts()).toBe(2);
  coordinator.abandon();
  await pending;
  expect(getVerifyAttempts()).toBe(2);
  expect(passkey.registration).toHaveBeenCalledTimes(1);
  expect(useVault.getState().phase).toBe("setup");
});

it("registers recovery with proof and retries a migrated bundle after verification fails", async () => {
  const session = { ...testSession(), userId: initial.bundle.id, hasRecoveryKey: false };
  const cloud = server(session);
  useVault.setState({ session });
  await syncNow();
  let failVerify = true;
  interceptRecoveryVerifyFailure(cloud, () => failVerify);
  passkey.authentication.mockResolvedValueOnce(prf());
  await expect(migrateToPasskey(initial.recoveryKey)).rejects.toThrow("recovery network failure");
  expect(
    (await currentDb().bundle())?.passkeyAccess?.credentials.map(({ id }) => id),
  ).toStrictEqual([primary]);
  expect(useVault.getState().session?.hasRecoveryKey).toBe(false);

  failVerify = false;
  const recoveryRequests = () =>
    cloud.fetch.mock.calls.filter(([path]) => path.startsWith("/api/account/recovery-key/"));
  const attempted = recoveryRequests().length;
  passkey.authentication.mockResolvedValueOnce(prf());
  await expect(migrateToPasskey(generateRecoveryKey())).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(recoveryRequests()).toHaveLength(attempted);

  passkey.authentication.mockResolvedValueOnce(prf());
  await migrateToPasskey(initial.recoveryKey);
  expect(useVault.getState().session?.hasRecoveryKey).toBe(true);
  const verifyCall = cloud.fetch.mock.calls.findLast(
    ([path]) => path === "/api/account/recovery-key/verify",
  );
  const payload = jsonBody(verifyCall?.[1]);
  expect(payload.recoveryPublicKey).toBe(
    await deriveRecoveryPublicKey(initial.recoveryKey, session.userId),
  );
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
  expect(countPostKeysCalls(cloud)).toBe(1);
  await checkApproval();
  expect(useVault.getState().session?.hasRecoveryKey).toBe(true);
});

it("reconciles a committed recovery registration after the response and first refresh are lost", async () => {
  const session = { ...testSession(), userId: initial.bundle.id, hasRecoveryKey: false };
  const cloud = server(session);
  useVault.setState({ session });
  await syncNow();
  interceptLostRecoveryCommit(cloud);
  passkey.authentication.mockResolvedValueOnce(prf());
  await expect(migrateToPasskey(initial.recoveryKey)).rejects.toThrow("登録結果を確認できません");
  expect(useVault.getState().session?.hasRecoveryKey).toBe(false);

  passkey.authentication.mockResolvedValueOnce(prf());
  await expect(migrateToPasskey(initial.recoveryKey)).rejects.toThrow(
    "復旧用認証鍵は登録済みですが、入力した復旧キーとの一致を確認できませんでした",
  );
  expect(useVault.getState().session).toMatchObject({
    userId: session.userId,
    deviceId: session.deviceId,
    hasRecoveryKey: true,
  });
  expect(
    cloud.fetch.mock.calls.filter(([path]) => path === "/api/account/recovery-key/verify"),
  ).toHaveLength(1);
  expect(
    cloud.fetch.mock.calls.filter(([path]) => path === "/api/account/recovery-key/options"),
  ).toHaveLength(2);
  expect(countPostKeysCalls(cloud)).toBe(1);
  await checkApproval();
  expect(useVault.getState().session?.hasRecoveryKey).toBe(true);
});

it("does not report recovery registration as confirmed if the session expires after verification", async () => {
  const session = { ...testSession(), userId: initial.bundle.id, hasRecoveryKey: false };
  const cloud = server(session);
  useVault.setState({ session });
  await syncNow();
  interceptSessionExpiryAfterRecoveryVerify(cloud);
  passkey.authentication.mockResolvedValueOnce(prf());
  await expect(migrateToPasskey(initial.recoveryKey)).rejects.toThrow("登録結果を確認できません");
  expect(useVault.getState().session).toBeNull();
  expect(
    (await currentDb().bundle())?.passkeyAccess?.credentials.map(({ id }) => id),
  ).toStrictEqual([primary]);
});
