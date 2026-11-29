import * as v from "valibot";
import { afterEach, expect, it, vi } from "vite-plus/test";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { signalPasskeyUserDetails } from "@/application/account/passkeys.client";
import { passkey, registerFixtureHooks } from "@/application/account/vault-auth.fixture";
import {
  addPasskey,
  closeAccountStore,
  createSyncedVault,
  lockVault,
  openVault,
  updateAccountDisplayName,
  useVault,
} from "@/application/vault.client";
import { encode, generateRecoveryKey } from "@veylo/crypto";
import {
  type Envelope,
  type KeyBundle,
  type Session,
  envelopeSchema,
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

function requestPath(input: string | URL | Request) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return new URL(raw, "http://localhost").pathname;
}

function mockDisplayNameServer(initialSession: Session) {
  let state: Session = { ...initialSession, rpId: "veylo.example", encryptedDisplayName: null };
  let bundle: KeyBundle | undefined;
  let version = 1;
  const registerOptionBodies: Record<string, unknown>[] = [];
  const registerVerifyBodies: Record<string, unknown>[] = [];
  const spareOptionBodies: Record<string, unknown>[] = [];
  const displayNameUpdates: Envelope[] = [];
  const baseOptions = {
    challenge: "challenge",
    rp: { name: "Veylo", id: "veylo.example" },
    user: { id: "user", name: "Veylo アカウント", displayName: "Veylo アカウント" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    deviceId: initialSession.deviceId,
    expiresInMs: 300_000,
  };
  const handlers = new Map<string, (init?: RequestInit) => Response>([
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
            ? v.parse(envelopeSchema, body.encryptedDisplayName)
            : null;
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
      (init) => {
        const body = jsonBody(init);
        spareOptionBodies.push(body);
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
      (init) => {
        const encrypted = v.parse(envelopeSchema, jsonBody(init).encryptedDisplayName);
        displayNameUpdates.push(encrypted);
        state = { ...state, encryptedDisplayName: encrypted };
        return Response.json({ ok: true });
      },
    ],
    ["/api/me", () => Response.json(state)],
    ["/api/workspaces", () => Response.json([])],
    ["/api/keys", () => Response.json({ bundle, version })],
    ["/api/sync", () => Response.json({ events: [], cursor: 0, more: false })],
  ]);
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const handler = handlers.get(requestPath(input));
      return Promise.resolve(handler ? handler(init) : Response.json({ ok: true }));
    }),
  );
  return { registerOptionBodies, registerVerifyBodies, spareOptionBodies, displayNameUpdates };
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
  const { registerOptionBodies, registerVerifyBodies, spareOptionBodies, displayNameUpdates } =
    mockDisplayNameServer(testSession(true));
  passkey.registration
    .mockResolvedValueOnce(prf("cred-primary"))
    .mockResolvedValueOnce(prf("cred-spare"));
  passkey.authentication
    .mockResolvedValueOnce(prf("cred-primary"))
    .mockResolvedValueOnce(prf("cred-primary"))
    .mockResolvedValueOnce(prf("cred-spare"));

  closeAccountStore();
  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, "Primary", "  仕事用アカウント  ");
  const accountId = useVault.getState().bundle?.id ?? "";
  expect(registerOptionBodies[0]).toEqual({ bundleId: accountId, displayName: "仕事用アカウント" });
  expect(registerVerifyBodies[0]).toHaveProperty("encryptedDisplayName");
  expect(JSON.stringify(registerVerifyBodies[0])).not.toContain("仕事用アカウント");
  expect(useVault.getState().accountDisplayName).toBe("仕事用アカウント");

  await addPasskey(undefined, "Spare Key");
  expect(spareOptionBodies[0]).toEqual({ displayName: "仕事用アカウント" });

  // Rename account display name and verify Signal API receives base64url(userId) + new name.
  expect(await updateAccountDisplayName("  個人メモ  ")).toBe("updated");
  expect(displayNameUpdates).toHaveLength(1);
  expect(JSON.stringify(displayNameUpdates[0])).not.toContain("個人メモ");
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
  useVault.setState({
    session: currentSession ? { ...currentSession, userId: crypto.randomUUID() } : null,
  });
  await expect(updateAccountDisplayName("別アカウント")).rejects.toThrow(
    "承認済みのクラウドアカウントで保管庫を開いてください",
  );
  expect(displayNameUpdates).toHaveLength(2);
});
