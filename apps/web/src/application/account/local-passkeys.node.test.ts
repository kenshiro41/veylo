import { afterEach, expect, it } from "vite-plus/test";
import { derToP1363 } from "@/application/account/local-passkeys-verify.client";
import {
  clearLocalChallenges,
  consumeLocalChallenge,
  issueLocalChallenge,
  sanitizeAccountLabel,
} from "@/application/account/local-passkeys.client";

afterEach(clearLocalChallenges);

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
  expect(() => consumeLocalChallenge(c1.id, "local-unlock", vaultA, 2000)).toThrow(
    "パスキー認証の有効期限が切れたか、状態が一致しません",
  );

  const expired = issueLocalChallenge("local-unlock", vaultA, 1000);
  expect(() =>
    consumeLocalChallenge(expired.id, "local-unlock", vaultA, 1000 + 5 * 60_000),
  ).toThrow("パスキー認証の有効期限が切れたか、状態が一致しません");

  const wrongPurpose = issueLocalChallenge("local-unlock", vaultA, 1000);
  expect(() => consumeLocalChallenge(wrongPurpose.id, "local-rotate", vaultA, 2000)).toThrow(
    "パスキー認証の有効期限が切れたか、状態が一致しません",
  );

  const wrongVault = issueLocalChallenge("local-unlock", vaultA, 1000);
  expect(() => consumeLocalChallenge(wrongVault.id, "local-unlock", vaultB, 2000)).toThrow(
    "パスキー認証の有効期限が切れたか、状態が一致しません",
  );

  const oldest = issueLocalChallenge("local-unlock", vaultA, 1000);
  for (let i = 0; i < 32; i++) issueLocalChallenge("local-unlock", vaultA, 1000 + i);
  expect(() => consumeLocalChallenge(oldest.id, "local-unlock", vaultA, 2000)).toThrow(
    "パスキー認証の有効期限が切れたか、状態が一致しません",
  );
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

it("validates local account label bounds", () => {
  expect(sanitizeAccountLabel(undefined)).toBe("");
  expect(() => sanitizeAccountLabel("a".repeat(101))).toThrow("表示名は100文字以内にしてください");
});
