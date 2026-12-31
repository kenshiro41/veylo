import { describe, expect, it } from "vite-plus/test";
import {
  isQuarantinableAttachmentFailure,
  verifyAttachment,
} from "@/application/attachments/attachment-validation.client";
import { encryptAttachment } from "@veylo/crypto";

const id = "00000000-0000-4000-8000-000000000001";
const vaultId = "00000000-0000-4000-8000-000000000002";
const otherVault = "00000000-0000-4000-8000-000000000003";
const generateKey = (usages: KeyUsage[] = ["encrypt", "decrypt"]) =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, usages);
const key = await generateKey();
const bytes = new Uint8Array([1, 2]);
const asset = await encryptAttachment(key, vaultId, 2, bytes, id);
const context = { keys: new Map([[`${vaultId}:2`, key]]), knownVaults: new Set([vaultId]) };

const verifyWith = (other: CryptoKey) =>
  verifyAttachment(id, asset, { ...context, keys: new Map([[`${vaultId}:2`, other]]) });

describe("attachment verification", () => {
  it("quarantines only authentication, foreign-vault, and corrupt failures", () => {
    expect(isQuarantinableAttachmentFailure("unauthenticated")).toBe(true);
    expect(isQuarantinableAttachmentFailure("foreign-vault")).toBe(true);
    expect(isQuarantinableAttachmentFailure("corrupt")).toBe(true);
    expect(isQuarantinableAttachmentFailure("wrong-workspace")).toBe(false);
    expect(isQuarantinableAttachmentFailure("key-unavailable")).toBe(false);
  });

  it("classifies malformed, mismatched, and foreign assets before decryption", async () => {
    await expect(verifyAttachment(id, { nope: true }, context)).resolves.toMatchObject({
      ok: false,
      kind: "corrupt",
    });
    await expect(verifyAttachment(otherVault, asset, context)).resolves.toMatchObject({
      ok: false,
      kind: "corrupt",
    });
    await expect(
      verifyAttachment(id, { ...asset, vaultId: otherVault }, context),
    ).resolves.toMatchObject({
      ok: false,
      kind: "foreign-vault",
    });
    await expect(
      verifyAttachment(id, asset, { ...context, expectedVaultId: otherVault }),
    ).resolves.toMatchObject({ ok: false, kind: "wrong-workspace" });
  });

  it("requires a current key while preserving the v1 key fallback", async () => {
    const legacy = await encryptAttachment(key, vaultId, 1, bytes, id);
    const fallback = { ...context, keys: new Map([[vaultId, key]]) };
    await expect(verifyAttachment(id, asset, fallback)).resolves.toMatchObject({
      ok: false,
      kind: "key-unavailable",
    });
    await expect(
      verifyAttachment(id, legacy, { ...context, keys: new Map() }),
    ).resolves.toMatchObject({ ok: false, kind: "key-unavailable" });
    await expect(verifyAttachment(id, legacy, fallback)).resolves.toStrictEqual({
      ok: true,
      asset: legacy,
      bytes,
    });
    await expect(verifyAttachment(id, asset, context)).resolves.toStrictEqual({
      ok: true,
      asset,
      bytes,
    });
  });

  it("distinguishes a failed authentication tag from an unusable decryption key", async () => {
    await expect(verifyWith(await generateKey())).resolves.toMatchObject({
      ok: false,
      kind: "unauthenticated",
    });
    await expect(verifyWith(await generateKey(["encrypt"]))).resolves.toMatchObject({
      ok: false,
      kind: "corrupt",
    });
  });
});
