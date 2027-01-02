import { type Request as WorkerRequest } from "@cloudflare/workers-types";
import { type MockInstance, afterEach, beforeEach, vi } from "vite-plus/test";
import {
  deriveRecoveryAuthKeyPair,
  deriveLegacyRecoveryAuthKeyPair,
  type DeviceKeyPair,
  generateDeviceKeyPair,
  signLegacyRecoveryChallenge,
  signDeviceProof,
  signRecoveryChallenge,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import { PQ_REVIEW, PQ_SUITE, type DeviceProofPurpose } from "@veylo/shared";
import { unusedDatabase } from "../../../../tests/fixtures/cloudflare";
import { humanCookie } from "../../../../tests/fixtures/human"; // Mock only external persistence and the authenticator; exercise real routing, schemas and hashing.
import legacy from "../../../../tests/fixtures/legacy-backup.json";
import { app, CryptoRollout, type Env } from "../index";
import { accounts, items, webauthn } from "./api-mocks";
export const bundle = legacy.bundle;
export const userId = bundle.id;
export const deviceId = crypto.randomUUID();
export const chromeUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
export const session = {
  id: "session-hash",
  userId,
  deviceId,
  reauthAt: Date.now(),
  expiresAt: Date.now() + 600000,
  createdAt: Date.now(),
};
export let env: Env;
export let notifyRoom: ReturnType<typeof vi.fn<(request: WorkerRequest) => Promise<Response>>>;
export let pages: {
  idFromName: ReturnType<typeof vi.fn<(name: string) => string>>;
  get: ReturnType<
    typeof vi.fn<
      () => { fetch: ReturnType<typeof vi.fn<(request: WorkerRequest) => Promise<Response>>> }
    >
  >;
};
export let rateLimit: ReturnType<typeof vi.fn<NonNullable<Env["RATE_LIMITER"]>["limit"]>>;
export let authLimit: ReturnType<typeof vi.fn<NonNullable<Env["AUTH_LIMITER"]>["limit"]>>;
export function storedFile(text: string) {
  return { body: new Blob([text]).stream(), httpEtag: '"etag"', text: async () => text };
}
export let files: {
  get: ReturnType<typeof vi.fn<Env["FILES"]["get"]>>;
  put: ReturnType<typeof vi.fn<Env["FILES"]["put"]>>;
  delete: ReturnType<typeof vi.fn<Env["FILES"]["delete"]>>;
};
let appendHeader: MockInstance<Headers["append"]>;
let setHeader: MockInstance<Headers["set"]>;
const afterEachFixture1 = () => vi.restoreAllMocks();
const rollout: Env["CRYPTO_ROLLOUT"] = {
  idFromName: (name) => name,
  get: () => ({ fetch: async () => new CryptoRollout(undefined, env).fetch() }),
};
const beforeEachFixture2 = () => {
  appendHeader = vi.spyOn(Headers.prototype, "append");
  setHeader = vi.spyOn(Headers.prototype, "set");
  for (const mock of [
    ...Object.values(accounts),
    ...Object.values(items),
    ...Object.values(webauthn),
  ]) {
    mock.mockReset();
  }
  files = {
    get: vi.fn().mockResolvedValue(null),
    put: vi.fn().mockResolvedValue({ etag: "etag" }),
    delete: vi.fn(),
  };
  notifyRoom = vi
    .fn<(request: WorkerRequest) => Promise<Response>>()
    .mockResolvedValue(new Response(null, { status: 204 }));
  pages = {
    idFromName: vi.fn((name: string) => name),
    get: vi.fn(() => ({ fetch: notifyRoom })),
  };
  rateLimit = vi.fn().mockResolvedValue({ success: true });
  authLimit = vi.fn().mockResolvedValue({ success: true });
  env = {
    DB: unusedDatabase,
    FILES: files,
    PAGES: pages,
    CRYPTO_ROLLOUT: rollout,
    APP_ORIGIN: "http://localhost",
    WORKSPACE_KEY_DISTRIBUTION: "review",
    RECOVERY_MANAGEMENT: "review",
    RP_ID: "localhost",
    TURNSTILE_SITE_KEY: "0x4test-site-key",
    TURNSTILE_SECRET_KEY: "test-secret-key",
    RATE_LIMITER: { limit: rateLimit },
    AUTH_LIMITER: { limit: authLimit },
  };
  accounts.session.mockResolvedValue({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "approved" },
  });
  accounts.account.mockResolvedValue({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: null,
    accessKeyVersion: 1,
  });
  accounts.hasDeviceGrant.mockResolvedValue(false);
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: null,
    encryptPublicKey: null,
    keyFingerprint: null,
  });
  accounts.listPasskeys.mockResolvedValue([]);
  accounts.listDevices.mockResolvedValue([]);
  accounts.passkeyCredentials.mockResolvedValue([
    { id: "credential-id", transports: ["internal"] },
  ]);
  accounts.enrollDeviceKey.mockResolvedValue(true);
  accounts.register.mockResolvedValue(true);
  accounts.hasBlockedAuthFailure.mockResolvedValue(false);
  accounts.reserveAuthFailure.mockResolvedValue(true);
  accounts.clearAuthFailures.mockImplementation(async () => {});
  accounts.rotateSession.mockResolvedValue(true);
  accounts.startPasskeySession.mockResolvedValue(true);
  accounts.createWorkspace.mockResolvedValue(true);
  accounts.renameWorkspace.mockResolvedValue(true);
  accounts.addInvitation.mockResolvedValue({ meta: { changes: 1 } });
  accounts.attachmentForUpload.mockImplementation((_userId: string, id: string) =>
    accounts.attachment(id),
  );
  accounts.addAttachment.mockResolvedValue({ meta: { changes: 1 } });
  accounts.vault.mockResolvedValue({ ...bundle.vaults[0], deleted: false, userId, writable: true });
};
export async function call(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  ...[headers = {}, verified = true]: [headers?: Record<string, string>, verified?: boolean]
) {
  const cookie = new Headers(headers).get("Cookie") ?? "veylo_session=session-token";
  const human = verified
    ? await humanCookie(env.TURNSTILE_SECRET_KEY, env.APP_ORIGIN.startsWith("https:"))
    : "";
  const background: Promise<unknown>[] = [];
  const response = await app.request(
    serverRequest(path, {
      method,
      headers: {
        Origin: env.APP_ORIGIN,
        "X-Veylo-Request": "1",
        "Content-Type": "application/json",
        ...(PQ_REVIEW && { "X-Veylo-Suite": PQ_SUITE }),
        ...headers,
        Cookie: [cookie, human].filter(Boolean).join("; "),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    undefined,
    env,
    {
      waitUntil: (promise) => {
        background.push(promise);
      },
      passThroughOnException() {},
      props: {},
    },
  );
  await Promise.all(background);
  return response;
}
export function serverRequest(path: string, init: RequestInit) {
  const request = new Request(`http://localhost/api${path}`, init); // Browser Request strips server-only Origin/Cookie headers; Hono receives them on the Worker.
  const headers = new Headers(init.headers);
  if (typeof init.body === "string" && !headers.has("Content-Length")) {
    headers.set("Content-Length", String(new TextEncoder().encode(init.body).length));
  }
  Object.defineProperty(request, "headers", { value: headers });
  return request;
}
export async function result(response: Response) {
  const body: unknown = await response.json();
  return { status: response.status, body };
} // Browser Response hides Set-Cookie; inspect the outgoing headers before that browser filter.
export const cookies = () =>
  [...appendHeader.mock.calls, ...setHeader.mock.calls]
    .filter(([name]) => name.toLowerCase() === "set-cookie")
    .map(([, value]) => value)
    .join("; ");
export function authentication() {
  accounts.consumeChallenge.mockResolvedValue({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "challenge",
  });
  accounts.passkey.mockResolvedValue({
    id: "credential-id",
    userId,
    publicKey: "-_8",
    counter: 1,
    transports: ["internal"],
  });
  accounts.advanceCounter.mockResolvedValue({ counter: 2 });
  webauthn.verifyAuthenticationResponse.mockResolvedValue({
    verified: true,
    authenticationInfo: { newCounter: 2 },
  });
}
export const authHeaders = {
  Cookie: "veylo_challenge=x; veylo_session=old-session; veylo_device=known-device",
};
export const authResponse = { id: "credential-id", response: { userHandle: btoa(userId) } };
export function registerFixtureHooks() {
  afterEach(afterEachFixture1);
  beforeEach(beforeEachFixture2);
}
export async function makeDeviceProof(
  purpose: DeviceProofPurpose,
  challenge: string,
  id: string = deviceId,
  existing?: DeviceKeyPair,
) {
  const pair = existing ?? (await generateDeviceKeyPair(id));
  const signature = await signDeviceProof(pair.signPrivateKey, {
    purpose,
    challenge,
    deviceId: pair.deviceId,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
  });
  return {
    pair,
    deviceProof: {
      deviceId: pair.deviceId,
      signPublicKey: pair.signPublicKey,
      encryptPublicKey: pair.encryptPublicKey,
      signature,
    },
  };
}

export {
  accounts,
  items,
  webauthn,
  deriveRecoveryAuthKeyPair,
  deriveLegacyRecoveryAuthKeyPair,
  generateDeviceKeyPair,
  signLegacyRecoveryChallenge,
  signRecoveryChallenge,
  wrapVaultAccessKeyForDevice,
};
