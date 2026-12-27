import * as v from "valibot";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vite-plus/test";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { signalPasskeyUserDetails } from "@/application/account/passkeys.client";
import { passkey, registerFixtureHooks } from "@/application/account/vault-auth.fixture";
import {
  addPasskey,
  closeAccountStore,
  connect,
  createSyncedVault,
  lockVault,
  openAccountStore,
  openVault,
  checkApproval,
  updateAccountDisplayName,
  useVault,
} from "@/application/vault.client";
import {
  encode,
  encryptAccountDisplayName,
  generateRecoveryKey,
  setupVault,
  unlock,
} from "@veylo/crypto";
import {
  accountDisplayNameEnvelopeSchema,
  type Envelope,
  type KeyBundle,
  type Session,
  idSchema,
  isRecord,
  keyBundleSchema,
} from "@veylo/shared";
import { jsonBody } from "../../../../../tests/fixtures/http";
import { testSession } from "../../../../../tests/fixtures/session";

registerFixtureHooks();

const originalSignal = Object.getOwnPropertyDescriptor(
  globalThis.PublicKeyCredential,
  "signalCurrentUserDetails",
);

afterEach(() => {
  if (originalSignal) {
    Object.defineProperty(
      globalThis.PublicKeyCredential,
      "signalCurrentUserDetails",
      originalSignal,
    );
  } else {
    Reflect.deleteProperty(globalThis.PublicKeyCredential, "signalCurrentUserDetails");
  }
});

const prf = (id: string) => ({
  id,
  rawId: id,
  type: "public-key",
  response: {},
  clientExtensionResults: { prf: { results: { first: new Uint8Array(32).fill(7).buffer } } },
});

function installSignalMock(fn?: ReturnType<typeof vi.fn>) {
  if (fn) {
    Object.defineProperty(globalThis.PublicKeyCredential, "signalCurrentUserDetails", {
      value: fn,
      configurable: true,
      writable: true,
    });
  } else {
    Reflect.deleteProperty(globalThis.PublicKeyCredential, "signalCurrentUserDetails");
  }
}

function mockDisplayNameServer(initialSession: Session) {
  let state: Session = { ...initialSession, rpId: "veylo.example", encryptedDisplayName: null };
  let activeCookieUserId: string | undefined;
  let bundle: KeyBundle | undefined;
  let version = 1;
  let syncCursor = 0;
  const syncEvents: { cursor: number; version: number; mutationId: unknown; item: unknown }[] = [];
  const registerOptionBodies: Record<string, unknown>[] = [];
  const registerVerifyBodies: Record<string, unknown>[] = [];
  const spareOptionBodies: Record<string, unknown>[] = [];
  const displayNameUpdates: { expectedUserId: string; encryptedDisplayName: Envelope }[] = [];
  let onDisplayNameRequest: (() => Promise<void> | void) | undefined;
  let onSpareOptionsRequest: (() => Promise<void> | void) | undefined;
  let onMeRequest: (() => Promise<Session | undefined> | Session | undefined) | undefined;
  const baseOptions = {
    challenge: "challenge",
    rp: { name: "Veylo", id: "veylo.example" },
    user: { id: "user", name: "Veylo アカウント", displayName: "Veylo アカウント" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    deviceId: initialSession.deviceId,
    expiresInMs: 300_000,
  };
  const handlers = new Map<
    string,
    (init: RequestInit | undefined, url: URL) => Promise<Response> | Response
  >([
    [
      "/api/auth/register/options",
      (init) => {
        const body = jsonBody(init);
        registerOptionBodies.push(body);
        const name = typeof body.displayName === "string" ? body.displayName : "Veylo アカウント";
        return Response.json({
          ...baseOptions,
          user: {
            id: encode(new TextEncoder().encode(String(body.bundleId))),
            name,
            displayName: name,
          },
        });
      },
    ],
    [
      "/api/auth/register/verify",
      (init) => {
        const body = jsonBody(init);
        registerVerifyBodies.push(body);
        bundle = v.parse(keyBundleSchema, body.bundle);
        const encrypted =
          body.encryptedDisplayName !== undefined
            ? v.parse(accountDisplayNameEnvelopeSchema, body.encryptedDisplayName)
            : null;
        activeCookieUserId = bundle.id;
        state = { ...state, userId: bundle.id, encryptedDisplayName: encrypted };
        return Response.json(state);
      },
    ],
    [
      "/api/auth/reauth/options",
      () => Response.json({ challenge: "reauth", deviceId: state.deviceId, rpId: "veylo.example" }),
    ],
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    [
      "/api/auth/passkeys/options",
      async (init) => {
        await onSpareOptionsRequest?.();
        const body = jsonBody(init);
        spareOptionBodies.push(body);
        if (body.expectedEncryptedDisplayName !== undefined) {
          const current = state.encryptedDisplayName ?? null;
          const expected = body.expectedEncryptedDisplayName ?? null;
          if (JSON.stringify(current) !== JSON.stringify(expected)) {
            return Response.json({ error: "DISPLAY_NAME_CONFLICT" }, { status: 409 });
          }
        }
        const name = typeof body.displayName === "string" ? body.displayName : "Veylo アカウント";
        return Response.json({
          ...baseOptions,
          user: { id: encode(new TextEncoder().encode(state.userId)), name, displayName: name },
        });
      },
    ],
    [
      "/api/auth/passkeys/verify",
      (init) => {
        const body = jsonBody(init);
        if (body.bundle) {
          bundle = v.parse(keyBundleSchema, body.bundle);
          return Response.json({ version: ++version });
        }
        return Response.json({ ok: true });
      },
    ],
    [
      "/api/account/display-name",
      async (init) => {
        await onDisplayNameRequest?.();
        const body = jsonBody(init);
        const expectedUserId = v.parse(idSchema, body.expectedUserId);
        if (activeCookieUserId && expectedUserId !== activeCookieUserId) {
          return Response.json({ error: "ACCOUNT_MISMATCH" }, { status: 400 });
        }
        const encrypted = v.parse(accountDisplayNameEnvelopeSchema, body.encryptedDisplayName);
        displayNameUpdates.push({ expectedUserId, encryptedDisplayName: encrypted });
        state = { ...state, encryptedDisplayName: encrypted };
        return Response.json({ ok: true });
      },
    ],
    [
      "/api/me",
      async () => {
        const override = await onMeRequest?.();
        return Response.json(override ?? state);
      },
    ],
    ["/api/workspaces", () => Response.json([])],
    ["/api/keys", () => Response.json({ bundle, version })],
    [
      "/api/sync",
      (init, url) => {
        if (init?.method === "POST") {
          const body = jsonBody(init);
          const item = v.parse(v.looseObject({ revisionId: idSchema }), body.item ?? body);
          syncCursor += 1;
          const event = {
            cursor: syncCursor,
            version: 1,
            mutationId: body.mutationId ?? item.revisionId,
            item: body.item ?? body,
          };
          syncEvents.push(event);
          return Response.json(event);
        }
        const after = Number(url.searchParams.get("cursor") ?? "0");
        const events = syncEvents.filter((event) => event.cursor > after);
        return Response.json({
          events,
          cursor: events.at(-1)?.cursor ?? after,
          more: false,
        });
      },
    ],
  ]);
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, "http://localhost");
      const handler = handlers.get(url.pathname);
      return Promise.resolve(handler ? handler(init, url) : Response.json({ ok: true }));
    }),
  );
  return {
    registerOptionBodies,
    registerVerifyBodies,
    spareOptionBodies,
    displayNameUpdates,
    setServerEncryptedDisplayName: (encrypted: Envelope | null) => {
      state = { ...state, encryptedDisplayName: encrypted };
    },
    setActiveCookieUserId: (id: string) => {
      activeCookieUserId = id;
    },
    setOnDisplayNameRequest: (hook?: () => Promise<void> | void) => {
      onDisplayNameRequest = hook;
    },
    setOnSpareOptionsRequest: (hook?: () => Promise<void> | void) => {
      onSpareOptionsRequest = hook;
    },
    setOnMeRequest: (hook?: () => Promise<Session | undefined> | Session | undefined) => {
      onMeRequest = hook;
    },
    getBundle: () => bundle,
    getSession: () => state,
  };
}

it("signals WebAuthn current user details when supported and degrades safely otherwise", async () => {
  const userId = crypto.randomUUID();
  const signalMock = vi.fn().mockResolvedValue(undefined);
  installSignalMock(signalMock);
  expect(
    await signalPasskeyUserDetails({
      rpId: "veylo.example",
      userId,
      displayName: "  仕事用  ",
    }),
  ).toBe("updated");
  expect(signalMock).toHaveBeenCalledExactlyOnceWith({
    rpId: "veylo.example",
    userId: encode(new TextEncoder().encode(userId)),
    name: "仕事用",
    displayName: "仕事用",
  });

  signalMock.mockRejectedValueOnce(new DOMException("NotSupported", "NotSupportedError"));
  expect(
    await signalPasskeyUserDetails({ rpId: "veylo.example", userId, displayName: "個人用" }),
  ).toBe("failed");

  installSignalMock(undefined);
  expect(
    await signalPasskeyUserDetails({ rpId: "veylo.example", userId, displayName: "個人用" }),
  ).toBe("unsupported");
});

it("registers, adds spare passkey with the same display name, updates existing accounts, and enforces account boundaries", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const signalMock = vi.fn().mockResolvedValue(undefined);
  installSignalMock(signalMock);
  const server = mockDisplayNameServer(testSession(true));
  passkey.registration
    .mockResolvedValueOnce(prf("cred-primary"))
    .mockResolvedValueOnce(prf("cred-spare"));
  passkey.authentication
    .mockResolvedValueOnce(prf("cred-primary"))
    .mockResolvedValueOnce(prf("cred-primary"))
    .mockResolvedValueOnce(prf("cred-spare"));

  closeAccountStore();
  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, undefined, "  仕事用アカウント  ");
  const accountId = useVault.getState().bundle?.id;
  assert(accountId !== undefined);
  expect(server.registerOptionBodies[0]).toEqual({
    bundleId: accountId,
    displayName: "仕事用アカウント",
  });
  expect(server.registerVerifyBodies[0]).toHaveProperty("encryptedDisplayName");
  expect(server.registerVerifyBodies[0]).not.toHaveProperty("passkeyName");
  expect(JSON.stringify(server.registerVerifyBodies[0])).not.toContain("仕事用アカウント");
  expect(useVault.getState().accountDisplayName).toBe("仕事用アカウント");

  await addPasskey(undefined, "Spare Key");
  expect(server.spareOptionBodies[0]).toMatchObject({
    displayName: "仕事用アカウント",
    expectedUserId: accountId,
  });

  // Rename account display name and verify Signal API receives base64url(userId) + new name.
  expect(await updateAccountDisplayName("  個人メモ  ")).toBe("updated");
  expect(server.displayNameUpdates).toHaveLength(1);
  expect(server.displayNameUpdates[0].expectedUserId).toBe(accountId);
  expect(JSON.stringify(server.displayNameUpdates[0])).not.toContain("個人メモ");
  expect(useVault.getState().accountDisplayName).toBe("個人メモ");
  expect(signalMock).toHaveBeenCalledWith({
    rpId: "veylo.example",
    userId: encode(new TextEncoder().encode(accountId)),
    name: "個人メモ",
    displayName: "個人メモ",
  });

  // Lock clears decrypted display name from memory; unlock restores it from encrypted envelope.
  await lockVault();
  expect(useVault.getState().accountDisplayName).toBeUndefined();
  await openVault(recovery);
  expect(useVault.getState().accountDisplayName).toBe("個人メモ");

  // Signal API failure does not prevent saving the updated display name.
  signalMock.mockRejectedValueOnce(new Error("authenticator busy"));
  expect(await updateAccountDisplayName("変更後の名前")).toBe("failed");
  expect(useVault.getState().accountDisplayName).toBe("変更後の名前");

  // Account boundary: mismatched session userId cannot overwrite the open vault's display name.
  const currentSession = useVault.getState().session;
  assert(currentSession);
  useVault.setState({
    session: { ...currentSession, userId: crypto.randomUUID() },
  });
  await expect(updateAccountDisplayName("別アカウント")).rejects.toThrow(
    "承認済みのクラウドアカウントで保管庫を開いてください",
  );
  expect(server.displayNameUpdates).toHaveLength(2);
});

it("rejects display name update when another tab switches cookie mid-flight and aborts state/Signal on lock during IDB write", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const signalMock = vi.fn().mockResolvedValue(undefined);
  installSignalMock(signalMock);
  const server = mockDisplayNameServer(testSession(true));
  passkey.registration.mockResolvedValueOnce(prf("cred-race"));

  closeAccountStore();
  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, undefined, "初期表示名");
  const accountId = useVault.getState().bundle?.id;
  assert(accountId !== undefined);
  signalMock.mockClear();

  // 1. Cookie switched to another account in another tab after update starts -> API rejects before DB write.
  server.setOnDisplayNameRequest(() => {
    server.setActiveCookieUserId(crypto.randomUUID());
  });
  await expect(updateAccountDisplayName("競合更新名")).rejects.toThrow();
  expect(server.displayNameUpdates).toHaveLength(0);
  expect(useVault.getState().accountDisplayName).toBe("初期表示名");
  expect(signalMock).not.toHaveBeenCalled();

  // Restore cookie to Account A.
  server.setOnDisplayNameRequest(undefined);
  server.setActiveCookieUserId(accountId);

  // 2. Lock vault while IDB meta.put is delayed -> locked state stays clean and Signal API is never called.
  const store = await openAccountStore(accountId);
  const { putStarted, putDeferred } = spyDelayedDisplayNamePut(store);

  const updatePromise = updateAccountDisplayName("ロック中更新");
  await putStarted.promise;
  await lockVault();
  putDeferred.resolve();
  await expect(updatePromise).rejects.toThrow();
  expect(useVault.getState().phase).toBe("locked");
  expect(useVault.getState().accountDisplayName).toBeUndefined();
  expect(signalMock).not.toHaveBeenCalled();
});

it("reconciles cross-device display name updates before spare passkey registration and fails closed on undecryptable ciphertext", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const server = mockDisplayNameServer(testSession(true));
  passkey.registration
    .mockResolvedValueOnce(prf("cred-d1"))
    .mockResolvedValueOnce(prf("cred-d1-spare"));
  passkey.authentication
    .mockResolvedValueOnce(prf("cred-d1"))
    .mockResolvedValueOnce(prf("cred-d1"))
    .mockResolvedValueOnce(prf("cred-d1-spare"));

  closeAccountStore();
  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, undefined, "端末1の初期名");
  const bundle = server.getBundle();
  assert(bundle);
  const unlockedKeys = await unlock(bundle, recovery);

  // Another device updates the encrypted display name on the server; refreshSession reconciles it.
  const renamedFromDevice2 = await encryptAccountDisplayName(bundle, unlockedKeys, "端末2で変更後");
  server.setServerEncryptedDisplayName(renamedFromDevice2);
  await checkApproval();
  expect(useVault.getState().accountDisplayName).toBe("端末2で変更後");

  // Another device updates again without refreshSession; addPasskey fetches latest and uses the new name.
  const latestFromDevice2 = await encryptAccountDisplayName(
    bundle,
    unlockedKeys,
    "最新の統一表示名",
  );
  server.setServerEncryptedDisplayName(latestFromDevice2);
  await addPasskey(undefined, "Spare From D1");
  expect(server.spareOptionBodies[0]).toMatchObject({ displayName: "最新の統一表示名" });
  expect(useVault.getState().accountDisplayName).toBe("最新の統一表示名");

  // Corrupted/undecryptable encryptedDisplayName fails closed instead of silently registering stale/default name.
  server.setServerEncryptedDisplayName({
    v: 1,
    iv: "AAAAAAAAAAAAAAAA",
    data: "B".repeat(48),
  });
  await expect(addPasskey(undefined, "Should Not Register")).rejects.toThrow(
    "アカウント表示名の復号に失敗しました",
  );
  expect(server.spareOptionBodies).toHaveLength(1);
});

it("does not leak plaintext display name when locking during connect('register') and recovers cleanly on unlock", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  mockDisplayNameServer(testSession(true));
  passkey.registration.mockResolvedValueOnce(prf("cred-cloud-reg"));
  passkey.authentication.mockResolvedValue(prf("cred-cloud-reg"));

  await lockVault();
  closeAccountStore();
  useVault.reset();
  const recovery = generateRecoveryKey();
  const initial = await setupVault(recovery);
  const accountId = initial.bundle.id;
  const store = await openAccountStore(accountId);
  await store.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(recovery);
  const { putStarted, putDeferred } = spyDelayedDisplayNamePut(store);

  const regPromise = connect("register", recovery, undefined, "ローカル同期名");
  await putStarted.promise;
  await lockVault();
  putDeferred.resolve();
  await regPromise.catch(() => {});

  expect(useVault.getState().phase).toBe("locked");
  expect(useVault.getState().accountDisplayName).toBeUndefined();

  vi.restoreAllMocks();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  await openVault(recovery);
  expect(useVault.getState().accountDisplayName).toBe("ローカル同期名");
});

it("resolves latest display name after reauth wait, retries on DISPLAY_NAME_CONFLICT, and reconciles post-options rename without blocking key commit or session lock", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const pendingSignal = Promise.withResolvers<void>();
  const signalMock = vi.fn().mockImplementation(() => pendingSignal.promise);
  installSignalMock(signalMock);
  const server = mockDisplayNameServer(testSession(true));
  passkey.registration
    .mockResolvedValueOnce(prf("cred-primary"))
    .mockResolvedValueOnce(prf("cred-spare-1"));

  closeAccountStore();
  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, undefined, "最初の名前");
  const bundle = server.getBundle();
  assert(bundle);
  const unlockedKeys = await unlock(bundle, recovery);

  // 1. Device 2 renames while assertPasskey(false) is waiting for user interaction.
  const reauthWait = Promise.withResolvers<ReturnType<typeof prf>>();
  passkey.authentication
    .mockImplementationOnce(() => reauthWait.promise)
    .mockResolvedValueOnce(prf("cred-spare-1"));

  // 2. Also trigger a DISPLAY_NAME_CONFLICT on the first /options attempt, then rename again before /verify finishes.
  const afterReauthEnvelope = await encryptAccountDisplayName(
    bundle,
    unlockedKeys,
    "再認証中の改名",
  );
  const conflictRetryEnvelope = await encryptAccountDisplayName(
    bundle,
    unlockedKeys,
    "競合リトライ後の名前",
  );
  const postOptionsEnvelope = await encryptAccountDisplayName(
    bundle,
    unlockedKeys,
    "verify前の最新名",
  );
  server.setOnSpareOptionsRequest(
    onFirstCall(() => {
      server.setServerEncryptedDisplayName(conflictRetryEnvelope);
    }),
  );
  passkey.registration.mockReset();
  passkey.registration.mockImplementationOnce(async () => {
    // Simulate another device renaming between /options and /verify.
    server.setServerEncryptedDisplayName(postOptionsEnvelope);
    return prf("cred-spare-1");
  });

  const addPromise = addPasskey(undefined, "Spare Race");
  // Rename while user is still on the reauth prompt.
  server.setServerEncryptedDisplayName(afterReauthEnvelope);
  reauthWait.resolve(prf("cred-primary"));
  // addPasskey resolves without waiting for pendingSignal and commits the new passkey bundle first.
  await addPromise;

  // Attempt 1 sent "再認証中の改名" (got 409), Attempt 2 retried with "競合リトライ後の名前".
  expect(server.spareOptionBodies).toHaveLength(2);
  expect(server.spareOptionBodies[0]).toMatchObject({ displayName: "再認証中の改名" });
  expect(server.spareOptionBodies[1]).toMatchObject({ displayName: "競合リトライ後の名前" });

  const store = await openAccountStore(bundle.id);
  const committedBundle = await store.meta.get("bundle");
  expect(JSON.stringify(committedBundle?.value)).toContain("cred-spare-1");

  // Background post-verify reconciliation detects "verify前の最新名" and fires Signal API without blocking.
  await vi.waitFor(() => {
    expect(useVault.getState().accountDisplayName).toBe("verify前の最新名");
    expect(signalMock).toHaveBeenLastCalledWith({
      rpId: "veylo.example",
      userId: encode(new TextEncoder().encode(bundle.id)),
      name: "verify前の最新名",
      displayName: "verify前の最新名",
    });
  });

  // Subsequent session operations proceed immediately even while pendingSignal is still unresolved.
  await lockVault();
  expect(useVault.getState().phase).toBe("locked");
  pendingSignal.resolve();
});

function mockRejectDisplayNameWrites(store: Awaited<ReturnType<typeof openAccountStore>>) {
  let rejected = 0;
  const originalPut = store.meta.put.bind(store.meta);
  const spy = vi.spyOn(store.meta, "put").mockImplementation((entry) => {
    if (entry.key !== "encryptedDisplayName") return originalPut(entry);
    rejected += 1;
    return store.meta.get("encryptedDisplayName").then(() => {
      throw new Error("IDB quota exceeded");
    });
  });
  return { count: () => rejected, restore: () => spy.mockRestore() };
}

it("skips IDB writes and decryption on unchanged /api/me and survives IDB cache failures on refresh, unlock, and update", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const signalMock = vi.fn().mockResolvedValue(undefined);
  installSignalMock(signalMock);
  const server = mockDisplayNameServer(testSession(true));
  passkey.registration.mockResolvedValueOnce(prf("cred-cache"));
  passkey.authentication.mockResolvedValue(prf("cred-cache"));

  closeAccountStore();
  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, undefined, "キャッシュ確認名");
  const accountId = useVault.getState().bundle?.id;
  assert(accountId !== undefined);
  const store = await openAccountStore(accountId);
  const bundle = server.getBundle();
  assert(bundle);
  const unlockedKeys = await unlock(bundle, recovery);

  // First checkApproval warms the in-memory cache; second checkApproval with unchanged envelope does 0 puts, 0 decrypts, and 0 signals.
  await checkApproval();
  signalMock.mockClear();
  const putSpy = vi.spyOn(store.meta, "put");
  const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
  await checkApproval();
  expect(putSpy.mock.calls.filter(([entry]) => entry.key === "encryptedDisplayName")).toHaveLength(
    0,
  );
  expect(decryptSpy).not.toHaveBeenCalled();
  expect(signalMock).not.toHaveBeenCalled();
  putSpy.mockRestore();
  decryptSpy.mockRestore();

  // Record existing IDB cache and reject BEFORE writing on all subsequent encryptedDisplayName puts.
  const storedDisplayName = async () => (await store.meta.get("encryptedDisplayName"))?.value;
  const beforeFail = await storedDisplayName();
  expect(beforeFail).toBeDefined();
  const failPut = mockRejectDisplayNameWrites(store);

  // 1. Refresh survives IDB cache failure, preserves old IDB value, and updates in-memory display name.
  const nextEnvelope = await encryptAccountDisplayName(bundle, unlockedKeys, "IDB失敗後も反映");
  server.setServerEncryptedDisplayName(nextEnvelope);
  await checkApproval();
  expect(failPut.count()).toBe(1);
  expect(await storedDisplayName()).toEqual(beforeFail);
  expect(useVault.getState().accountDisplayName).toBe("IDB失敗後も反映");

  // 2. Unlock actually attempts to write the newer session envelope, survives the rejection, and opens cleanly.
  await lockVault();
  await openVault(recovery);
  expect(failPut.count()).toBe(2);
  expect(await storedDisplayName()).toEqual(beforeFail);
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().accountDisplayName).toBe("IDB失敗後も反映");

  // 3. Server-confirmed display name update survives IDB cache failure and still updates state + Signal API.
  expect(await updateAccountDisplayName("更新時IDB失敗")).toBe("updated");
  expect(failPut.count()).toBe(3);
  expect(await storedDisplayName()).toEqual(beforeFail);
  expect(useVault.getState().accountDisplayName).toBe("更新時IDB失敗");
  expect(signalMock).toHaveBeenLastCalledWith({
    rpId: "veylo.example",
    userId: encode(new TextEncoder().encode(accountId)),
    name: "更新時IDB失敗",
    displayName: "更新時IDB失敗",
  });
  failPut.restore();
});

it("survives IDB cache failure after server-confirmed cloud registration", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  mockDisplayNameServer(testSession(true));
  passkey.registration.mockResolvedValueOnce(prf("cred-reg-idb-fail"));

  await lockVault();
  closeAccountStore();
  useVault.reset();
  const recovery = generateRecoveryKey();
  const localInitial = await setupVault(recovery);
  const regStore = await openAccountStore(localInitial.bundle.id);
  await regStore.meta.put({ key: "bundle", value: localInitial.bundle });
  await openVault(recovery);
  const failPut = mockRejectDisplayNameWrites(regStore);

  await connect("register", recovery, undefined, "登録時IDB失敗");
  expect(failPut.count()).toBe(1);
  expect(await regStore.meta.get("encryptedDisplayName")).toBeUndefined();
  expect(useVault.getState().accountDisplayName).toBe("登録時IDB失敗");
  failPut.restore();
});

it("serializes delayed post-spare GET with external rename + normal refresh and signals C without blocking session lock", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const pendingSignal = Promise.withResolvers<void>();
  const signalMock = vi.fn().mockImplementation(() => pendingSignal.promise);
  installSignalMock(signalMock);
  const server = mockDisplayNameServer(testSession(true));
  passkey.registration
    .mockResolvedValueOnce(prf("cred-race-primary"))
    .mockResolvedValueOnce(prf("cred-race-spare"));
  passkey.authentication
    .mockResolvedValueOnce(prf("cred-race-primary"))
    .mockResolvedValueOnce(prf("cred-race-spare"));

  closeAccountStore();
  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, undefined, "初期A");
  const bundle = server.getBundle();
  assert(bundle);
  const unlockedKeys = await unlock(bundle, recovery);
  const staleBEnvelope = await encryptAccountDisplayName(bundle, unlockedKeys, "古いB");
  const externalCEnvelope = await encryptAccountDisplayName(bundle, unlockedKeys, "外部改名C");

  const { delayedMeStarted, delayedMeRelease } = delaySecondMeRequest(server);

  passkey.registration.mockReset();
  passkey.registration.mockImplementationOnce(async () => {
    server.setServerEncryptedDisplayName(staleBEnvelope);
    return prf("cred-race-spare");
  });

  await addPasskey(undefined, "Spare Delayed Reconcile");
  await delayedMeStarted.promise;

  // Snapshot stale B for the in-flight GET, then another device renames to C and normal refresh runs.
  const staleBSession: Session = { ...server.getSession(), encryptedDisplayName: staleBEnvelope };
  server.setServerEncryptedDisplayName(externalCEnvelope);
  const refreshPromise = checkApproval();

  // Release delayed B GET; session lock serializes B -> refresh(C) without awaiting pendingSignal.
  delayedMeRelease.resolve(staleBSession);
  await refreshPromise;

  const store = await openAccountStore(bundle.id);
  expect(useVault.getState().accountDisplayName).toBe("外部改名C");
  expect(useVault.getState().session?.encryptedDisplayName).toEqual(externalCEnvelope);
  expect((await store.meta.get("encryptedDisplayName"))?.value).toEqual(externalCEnvelope);

  // Without any local rename D, normal refresh signals the authenticator with C as the final name.
  await vi.waitFor(() => {
    expect(signalMock).toHaveBeenLastCalledWith({
      rpId: "veylo.example",
      userId: encode(new TextEncoder().encode(bundle.id)),
      name: "外部改名C",
      displayName: "外部改名C",
    });
  });

  // Pending Signal API does not hold the session lock for subsequent session operations.
  await lockVault();
  expect(useVault.getState().phase).toBe("locked");
  pendingSignal.resolve();
});
it("signals authenticator for newly added passkey even when normal refresh applies the renamed display name first", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const signalMock = vi.fn().mockResolvedValue(undefined);
  installSignalMock(signalMock);
  const server = mockDisplayNameServer(testSession(true));
  passkey.registration
    .mockResolvedValueOnce(prf("cred-sig-primary"))
    .mockResolvedValueOnce(prf("cred-sig-spare"));
  passkey.authentication
    .mockResolvedValueOnce(prf("cred-sig-primary"))
    .mockResolvedValueOnce(prf("cred-sig-spare"));

  closeAccountStore();
  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, undefined, "初期A");
  const bundle = server.getBundle();
  assert(bundle);
  const unlockedKeys = await unlock(bundle, recovery);
  const renamedBEnvelope = await encryptAccountDisplayName(bundle, unlockedKeys, "別端末改名B");

  let refreshPromise: Promise<unknown> | undefined;
  passkey.registration.mockReset();
  passkey.registration.mockImplementationOnce(async () => {
    // Another device renames to B between /options and /verify, and normal refresh queues ahead of post-spare.
    server.setServerEncryptedDisplayName(renamedBEnvelope);
    refreshPromise = checkApproval();
    return prf("cred-sig-spare");
  });

  await addPasskey(undefined, "Spare Refresh First");
  await refreshPromise;

  // Normal refresh already applied B to state & IDB, yet post-spare still signals the authenticator with B.
  await vi.waitFor(() => {
    expect(useVault.getState().accountDisplayName).toBe("別端末改名B");
    expect(useVault.getState().session?.encryptedDisplayName).toEqual(renamedBEnvelope);
    expect(signalMock).toHaveBeenCalledWith({
      rpId: "veylo.example",
      userId: encode(new TextEncoder().encode(bundle.id)),
      name: "別端末改名B",
      displayName: "別端末改名B",
    });
  });
});

function isIdbKeyRequest(val: unknown): val is IDBRequest<IDBValidKey> {
  return val instanceof IDBRequest;
}

it("opens a newly created synced vault cleanly when encryptedDisplayName IDB cache write fails", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  mockDisplayNameServer(testSession(true));
  passkey.registration.mockResolvedValueOnce(prf("cred-create-idb-fail"));

  const idbReject = spyRejectIdbDisplayNamePut();
  onTestFinished(() => idbReject.restore());
  closeAccountStore();

  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, undefined, "新規作成IDB失敗");
  const accountId = useVault.getState().bundle?.id;
  assert(accountId !== undefined);
  expect(idbReject.count()).toBe(1);
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().accountDisplayName).toBe("新規作成IDB失敗");

  const createdStore = await openAccountStore(accountId);
  await createdStore.transaction("r", createdStore.meta, async () => {
    expect((await createdStore.meta.get("bundle"))?.value).toBeDefined();
    expect((await createdStore.meta.get("userId"))?.value).toBe(accountId);
    expect(await createdStore.meta.get("encryptedDisplayName")).toBeUndefined();
  });
});

function spyDelayedDisplayNamePut(store: Awaited<ReturnType<typeof openAccountStore>>) {
  const putStarted = Promise.withResolvers<void>();
  const putDeferred = Promise.withResolvers<void>();
  const originalPut = store.meta.put.bind(store.meta);
  vi.spyOn(store.meta, "put").mockImplementation((entry) => {
    if (entry.key !== "encryptedDisplayName") return originalPut(entry);
    putStarted.resolve();
    return originalPut(entry).then(async (key) => {
      await putDeferred.promise;
      return key;
    });
  });
  return { putStarted, putDeferred };
}

function onFirstCall(fn: () => void) {
  let calls = 0;
  return () => {
    calls += 1;
    if (calls === 1) fn();
  };
}

function delaySecondMeRequest(server: ReturnType<typeof mockDisplayNameServer>) {
  const delayedMeStarted = Promise.withResolvers<void>();
  const delayedMeRelease = Promise.withResolvers<Session | undefined>();
  let meCalls = 0;
  server.setOnMeRequest(() => {
    meCalls += 1;
    // Call 1 is resolveDisplayNameForSparePasskey before /options; Call 2 is post-spare reconcile.
    if (meCalls === 2) {
      delayedMeStarted.resolve();
      return delayedMeRelease.promise;
    }
    return undefined;
  });
  return { delayedMeStarted, delayedMeRelease };
}

function spyRejectIdbDisplayNamePut() {
  const idbPutDescriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "put");
  const originalIdbPut: unknown = idbPutDescriptor?.value;
  if (typeof originalIdbPut !== "function") throw new Error("IDBObjectStore.prototype.put missing");
  let rejectedWrites = 0;
  const idbSpy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey,
  ) {
    if (isRecord(value) && value.key === "encryptedDisplayName") {
      rejectedWrites += 1;
      throw new DOMException("IDB quota exceeded", "QuotaExceededError");
    }
    const req: unknown = Reflect.apply(
      originalIdbPut,
      this,
      key === undefined ? [value] : [value, key],
    );
    if (!isIdbKeyRequest(req)) throw new Error("unexpected IDBRequest");
    return req;
  });
  return { count: () => rejectedWrites, restore: () => idbSpy.mockRestore() };
}
