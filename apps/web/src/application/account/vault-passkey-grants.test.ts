import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { PasskeyKey } from "@/application/account/passkeys.client";
import type * as CryptoModule from "@veylo/crypto";
import { generateDeviceKeyPair } from "@veylo/crypto";
import type { KeyBundle, Session } from "@veylo/shared";
import { type LocalStore, createAccountStore, deleteAllAccountStores } from "@veylo/storage";

const { loadDeviceIdentityMock, claimDeviceAccessKeyMock, storeSelfDeviceGrantMock, unwrapMock } =
  vi.hoisted(() => ({
    loadDeviceIdentityMock: vi.fn(),
    claimDeviceAccessKeyMock: vi.fn(),
    storeSelfDeviceGrantMock: vi.fn(),
    unwrapMock: vi.fn(),
  }));

vi.mock("@/application/devices/device-identity.client", () => ({
  loadDeviceIdentity: loadDeviceIdentityMock,
  claimDeviceAccessKey: claimDeviceAccessKeyMock,
  storeSelfDeviceGrant: storeSelfDeviceGrantMock,
}));

vi.mock("@veylo/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof CryptoModule>();
  return {
    ...actual,
    unwrapAccessKeyWithPasskey: unwrapMock,
  };
});

import {
  maybeUploadSelfGrant,
  unwrapWithPrfOrGrant,
} from "@/application/account/vault-passkey-grants.client";
import { ApiError } from "@veylo/api-client";

const TEST_ACCOUNT_ID = "0195a000-0000-7000-8000-000000000002";

const session: Session = {
  userId: TEST_ACCOUNT_ID,
  deviceId: "dev-1",
  approved: true,
  hasGrant: true,
  rpId: "veylo.example",
  encryptedDisplayName: null,
};
const vakBytes = new Uint8Array([1, 2, 3, 4]);
async function makePasskeyKey(): Promise<PasskeyKey> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  return { id: "cred-1", key };
}
const bundleV1: KeyBundle = {
  v: 1,
  id: TEST_ACCOUNT_ID,
  kdf: null,
  vaults: [],
  passkeyAccess: {
    v: 1,
    keyVersion: 1,
    recovery: { v: 1, iv: "aXY", data: "ZGF0YQ" },
    credentials: [],
  },
};
const bundleV2: KeyBundle = {
  ...bundleV1,
  passkeyAccess: {
    v: 1,
    keyVersion: 2,
    recovery: { v: 1, iv: "aXY", data: "ZGF0YQ" },
    credentials: [],
  },
};

let store: LocalStore;

beforeEach(async () => {
  vi.clearAllMocks();
  await deleteAllAccountStores();
  store = createAccountStore(TEST_ACCOUNT_ID);
});

afterEach(async () => {
  store.close();
  await deleteAllAccountStores();
  vi.restoreAllMocks();
});

it("uploads self grant only when missing or replace=true and identity matches", async () => {
  const identity = await generateDeviceKeyPair("dev-1");

  // Already hasGrant and replace=false -> no-op
  await maybeUploadSelfGrant(store, { ...session, hasGrant: true }, vakBytes);
  expect(loadDeviceIdentityMock).not.toHaveBeenCalled();

  // Missing identity -> no-op
  loadDeviceIdentityMock.mockResolvedValueOnce(undefined);
  await maybeUploadSelfGrant(store, { ...session, hasGrant: false }, vakBytes);
  expect(storeSelfDeviceGrantMock).not.toHaveBeenCalled();

  // Mismatched deviceId -> no-op
  loadDeviceIdentityMock.mockResolvedValueOnce({ ...identity, deviceId: "other-dev" });
  await maybeUploadSelfGrant(store, { ...session, hasGrant: false }, vakBytes);
  expect(storeSelfDeviceGrantMock).not.toHaveBeenCalled();

  // Matching identity with replace=true -> uploads and swallows error
  loadDeviceIdentityMock.mockResolvedValueOnce(identity);
  storeSelfDeviceGrantMock.mockRejectedValueOnce(new Error("network"));
  await maybeUploadSelfGrant(store, { ...session, hasGrant: true }, vakBytes, {
    accessKeyVersion: 3,
    replace: true,
  });
  expect(storeSelfDeviceGrantMock).toHaveBeenCalledWith(identity, TEST_ACCOUNT_ID, vakBytes, 3);
});

it("unwraps via grant when credential is missing or VAK rotated since localBundle", async () => {
  const identity = await generateDeviceKeyPair("dev-1");
  const credential = await makePasskeyKey();
  loadDeviceIdentityMock.mockResolvedValue(identity);
  claimDeviceAccessKeyMock.mockResolvedValueOnce(vakBytes);

  const fromNoCred = await unwrapWithPrfOrGrant({
    store,
    target: bundleV2,
    credential: undefined,
    session,
  });
  expect(fromNoCred).toBe(vakBytes);
  expect(claimDeviceAccessKeyMock).toHaveBeenCalledWith(store, identity, TEST_ACCOUNT_ID, 2);

  // Rotated since localBundle -> skips PRF and claims grant directly
  claimDeviceAccessKeyMock.mockResolvedValueOnce(vakBytes);
  const fromRotated = await unwrapWithPrfOrGrant({
    store,
    target: bundleV2,
    credential,
    session,
    localBundle: bundleV1,
  });
  expect(fromRotated).toBe(vakBytes);
  expect(unwrapMock).not.toHaveBeenCalled();

  // 404 from claimDeviceAccessKey returns undefined
  claimDeviceAccessKeyMock.mockRejectedValueOnce(new ApiError(404, "not found"));
  expect(
    await unwrapWithPrfOrGrant({ store, target: bundleV1, credential: undefined, session }),
  ).toBeUndefined();

  // Non-404 ApiError rethrows
  claimDeviceAccessKeyMock.mockRejectedValueOnce(new ApiError(500, "server error"));
  await expect(
    unwrapWithPrfOrGrant({ store, target: bundleV1, credential: undefined, session }),
  ).rejects.toThrow("API: 500");
});

it("falls back to grant when PRF unwrap fails and rethrows when grant unavailable", async () => {
  const identity = await generateDeviceKeyPair("dev-1");
  const credential = await makePasskeyKey();

  // PRF succeeds directly
  unwrapMock.mockResolvedValueOnce(vakBytes);
  expect(await unwrapWithPrfOrGrant({ store, target: bundleV1, credential, session })).toBe(
    vakBytes,
  );

  // PRF fails -> falls back to grant when session.hasGrant !== false
  unwrapMock.mockRejectedValueOnce(new Error("prf mismatch"));
  loadDeviceIdentityMock.mockResolvedValueOnce(identity);
  claimDeviceAccessKeyMock.mockResolvedValueOnce(vakBytes);
  expect(await unwrapWithPrfOrGrant({ store, target: bundleV1, credential, session })).toBe(
    vakBytes,
  );

  // PRF fails and session.hasGrant === false -> rethrows PRF error without claiming
  unwrapMock.mockRejectedValueOnce(new Error("prf failed"));
  await expect(
    unwrapWithPrfOrGrant({
      store,
      target: bundleV1,
      credential,
      session: { ...session, hasGrant: false },
    }),
  ).rejects.toThrow("prf failed");

  // PRF fails and grant returns 404 -> rethrows original PRF error
  unwrapMock.mockRejectedValueOnce(new Error("prf failed again"));
  loadDeviceIdentityMock.mockResolvedValueOnce(identity);
  claimDeviceAccessKeyMock.mockRejectedValueOnce(new ApiError(404, "missing"));
  await expect(
    unwrapWithPrfOrGrant({ store, target: bundleV1, credential, session }),
  ).rejects.toThrow("prf failed again");
});
