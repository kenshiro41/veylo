import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { passkey } from "@/application/account/passkey-mock";
vi.mock("@simplewebauthn/browser", async () => {
  const mock = await import("@/application/account/passkey-mock");
  return {
    startRegistration: mock.passkey.registration,
    startAuthentication: mock.passkey.authentication,
  };
});
import {
  assertLocalPasskey,
  clearLocalChallenges,
  consumeLocalChallenge,
  derToP1363,
  issueLocalChallenge,
  loadAccountLabel,
  loadLocalPasskeys,
  MISSING_LOCAL_PRF_MESSAGE,
  registerLocalPasskey,
  sanitizeAccountLabel,
  saveAccountLabel,
  saveLocalPasskeys,
  verifyLocalAssertionResponse,
  verifyLocalRegistrationResponse,
} from "@/application/account/local-passkeys.client";
import { encode } from "@veylo/crypto";
import { createAccountStore, deleteAllAccountStores } from "@veylo/storage";
import { VirtualPasskeyAuthenticator } from "../../../../../tests/fixtures/local-passkey";

let authenticator: VirtualPasskeyAuthenticator;

beforeEach(async () => {
  clearLocalChallenges();
  await deleteAllAccountStores();
  authenticator = new VirtualPasskeyAuthenticator();
  passkey.registration.mockReset().mockImplementation(authenticator.registerInput);
  passkey.authentication.mockReset().mockImplementation(authenticator.authenticateInput);
});

afterEach(async () => {
  clearLocalChallenges();
  vi.restoreAllMocks();
  await deleteAllAccountStores();
});

function buildDerSig(rBody: Uint8Array, sBody: Uint8Array) {
  const len = 2 + rBody.length + 2 + sBody.length;
  const out = new Uint8Array(2 + len);
  out[0] = 0x30;
  out[1] = len;
  out[2] = 0x02;
  out[3] = rBody.length;
  out.set(rBody, 4);
  out[4 + rBody.length] = 0x02;
  out[5 + rBody.length] = sBody.length;
  out.set(sBody, 6 + rBody.length);
  return out;
}

it("issues single-use scoped challenges with expiry and eviction limits", () => {
  const vaultA = crypto.randomUUID();
  const vaultB = crypto.randomUUID();
  const c1 = issueLocalChallenge("local-unlock", vaultA, 1000);
  expect(consumeLocalChallenge(c1.id, "local-unlock", vaultA, 2000)).toBe(c1.challenge);
  expect(() => consumeLocalChallenge(c1.id, "local-unlock", vaultA, 2000)).toThrow();

  const expired = issueLocalChallenge("local-unlock", vaultA, 1000);
  expect(() =>
    consumeLocalChallenge(expired.id, "local-unlock", vaultA, 1000 + 5 * 60_000),
  ).toThrow();

  const wrongPurpose = issueLocalChallenge("local-unlock", vaultA, 1000);
  expect(() => consumeLocalChallenge(wrongPurpose.id, "local-rotate", vaultA, 2000)).toThrow();

  const wrongVault = issueLocalChallenge("local-unlock", vaultA, 1000);
  expect(() => consumeLocalChallenge(wrongVault.id, "local-unlock", vaultB, 2000)).toThrow();

  const oldest = issueLocalChallenge("local-unlock", vaultA, 1000);
  for (let i = 0; i < 32; i++) issueLocalChallenge("local-unlock", vaultA, 1000 + i);
  expect(() => consumeLocalChallenge(oldest.id, "local-unlock", vaultA, 2000)).toThrow();
});

it("converts canonical ASN.1 DER ECDSA signatures to P1363 and rejects non-canonical inputs", () => {
  const rValid = new Uint8Array(33);
  rValid[0] = 0x00;
  rValid[1] = 0x80;
  rValid[32] = 0x01;
  const sValid = new Uint8Array([0x02]);
  const p1363 = derToP1363(buildDerSig(rValid, sValid));
  expect(p1363).toHaveLength(64);
  expect(p1363[0]).toBe(0x80);
  expect(p1363[31]).toBe(0x01);
  expect(p1363[63]).toBe(0x02);

  const malformed: Uint8Array[] = [
    new Uint8Array([0x30, 0x04, 0x02, 0x00, 0x02, 0x00]),
    buildDerSig(new Uint8Array([0x80]), new Uint8Array([0x01])),
    buildDerSig(new Uint8Array([0x00, 0x7f]), new Uint8Array([0x01])),
    buildDerSig(new Uint8Array([0x00]), new Uint8Array([0x00])),
    new Uint8Array([...buildDerSig(new Uint8Array([1]), new Uint8Array([1])), 0xff]),
    new Uint8Array([0x31, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]),
  ];
  for (const candidate of malformed) expect(() => derToP1363(candidate)).toThrow("署名形式");
});

it("verifies registration & assertion origin, rpId, flags, signature, counter, userHandle, and PRF", async () => {
  const vaultId = crypto.randomUUID();
  const regChallenge = issueLocalChallenge("local-register", vaultId);
  const registration = await authenticator.register({
    rp: { name: "Veylo", id: window.location.hostname },
    user: { id: encode(new TextEncoder().encode(vaultId)), name: "Main", displayName: "Main" },
    challenge: regChallenge.challenge,
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  });

  await expect(
    verifyLocalRegistrationResponse({
      response: registration,
      expectedChallenge: regChallenge.challenge,
      expectedOrigin: "https://evil.example",
      expectedRpId: window.location.hostname,
    }),
  ).rejects.toThrow("オリジン");

  await expect(
    verifyLocalRegistrationResponse({
      response: registration,
      expectedChallenge: regChallenge.challenge,
      expectedOrigin: window.location.origin,
      expectedRpId: "evil.example",
    }),
  ).rejects.toThrow("RP ID");

  const record = await verifyLocalRegistrationResponse({
    response: registration,
    expectedChallenge: regChallenge.challenge,
    expectedOrigin: window.location.origin,
    expectedRpId: window.location.hostname,
    name: "Primary",
  });
  expect(record).toMatchObject({ id: registration.id, algorithm: -7, counter: 0, name: "Primary" });

  const noUv = await authenticator.register(
    {
      rp: { name: "Veylo", id: window.location.hostname },
      user: { id: encode(new TextEncoder().encode(vaultId)), name: "NoUV", displayName: "NoUV" },
      challenge: regChallenge.challenge,
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    },
    { userVerified: false },
  );
  await expect(
    verifyLocalRegistrationResponse({
      response: noUv,
      expectedChallenge: regChallenge.challenge,
      expectedOrigin: window.location.origin,
      expectedRpId: window.location.hostname,
    }),
  ).rejects.toThrow("User Verification");

  const authChallenge = issueLocalChallenge("local-unlock", vaultId);
  const assertion = await authenticator.authenticate({
    challenge: authChallenge.challenge,
    rpId: window.location.hostname,
    allowCredentials: [{ id: record.id, type: "public-key" }],
    extensions: { prf: { eval: { first: new Uint8Array(32) } } },
  });
  const verified = await verifyLocalAssertionResponse({
    assertion,
    expectedChallenge: authChallenge.challenge,
    expectedOrigin: window.location.origin,
    expectedRpId: window.location.hostname,
    expectedVaultId: vaultId,
    record: { ...record, counter: 0 },
    requireStoredKey: true,
  });
  expect(verified.newCounter).toBe(1);

  await expect(
    verifyLocalAssertionResponse({
      assertion: {
        ...assertion,
        response: {
          ...assertion.response,
          signature: encode(buildDerSig(new Uint8Array([1, 2]), new Uint8Array([3, 4]))),
        },
      },
      expectedChallenge: authChallenge.challenge,
      expectedOrigin: window.location.origin,
      expectedRpId: window.location.hostname,
      expectedVaultId: vaultId,
      record,
      requireStoredKey: true,
    }),
  ).rejects.toThrow("署名を検証できませんでした");

  await expect(
    verifyLocalAssertionResponse({
      assertion,
      expectedChallenge: authChallenge.challenge,
      expectedOrigin: window.location.origin,
      expectedRpId: window.location.hostname,
      expectedVaultId: vaultId,
      record: { ...record, counter: 5 },
      requireStoredKey: true,
    }),
  ).rejects.toThrow("署名カウンタ");

  await expect(
    verifyLocalAssertionResponse({
      assertion,
      expectedChallenge: authChallenge.challenge,
      expectedOrigin: window.location.origin,
      expectedRpId: window.location.hostname,
      expectedVaultId: crypto.randomUUID(),
      record,
      requireStoredKey: true,
    }),
  ).rejects.toThrow("別の保管庫");

  await expect(
    verifyLocalAssertionResponse({
      assertion,
      expectedChallenge: authChallenge.challenge,
      expectedOrigin: window.location.origin,
      expectedRpId: window.location.hostname,
      expectedVaultId: vaultId,
      requireStoredKey: true,
    }),
  ).rejects.toThrow("一致しません");
});

it("clears challenge on cancel, rejects missing PRF on ceremony, and validates stored metadata", async () => {
  const vaultId = crypto.randomUUID();
  const { record } = await registerLocalPasskey({
    vaultId,
    passkeyName: "Mac",
    accountLabel: "Work",
  });
  expect(record.name).toBe("Mac");

  passkey.authentication.mockRejectedValueOnce(new DOMException("cancel", "NotAllowedError"));
  await expect(
    assertLocalPasskey({ vaultId, allowRecords: [record], purpose: "local-unlock" }),
  ).rejects.toThrow();

  passkey.authentication.mockImplementationOnce(
    (input: Parameters<typeof authenticator.authenticateInput>[0]) =>
      authenticator.authenticateInput(input, { withPrf: false }),
  );
  await expect(
    assertLocalPasskey({ vaultId, allowRecords: [record], purpose: "local-unlock" }),
  ).rejects.toThrow(MISSING_LOCAL_PRF_MESSAGE);

  const store = createAccountStore(vaultId);
  await store.open();
  try {
    await saveLocalPasskeys(store, [record]);
    expect(await loadLocalPasskeys(store)).toEqual([record]);
    await store.meta.put({ key: "localPasskeys", value: [{ id: 123 }] satisfies unknown[] });
    await expect(loadLocalPasskeys(store)).rejects.toThrow();

    await saveAccountLabel(store, "My Vault");
    expect(await loadAccountLabel(store)).toBe("My Vault");
    expect(sanitizeAccountLabel(undefined)).toBe("");
    expect(() => sanitizeAccountLabel("a".repeat(101))).toThrow();
    await expect(saveLocalPasskeys(store, [{ ...record, counter: -1 }])).rejects.toThrow();
  } finally {
    store.close();
  }
});
