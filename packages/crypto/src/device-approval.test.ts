import { expect, it } from "vite-plus/test";
import {
  PQ_REVIEW,
  type OobApprovalRequest,
  type DeviceKeyGrant,
  type KeyResponse,
} from "@veylo/shared";
import {
  signApprovalConfirmation,
  signApprovalRequest,
  verifyApprovalConfirmationMac,
  verifyApprovalRequestMac,
} from "./device-approval";

const secret = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const request: OobApprovalRequest = {
  version: 2,
  method: "oob",
  requestId: "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8",
  userId: "11111111-1111-4111-8111-111111111111",
  targetDeviceId: "22222222-2222-4222-8222-222222222222",
  targetSignPublicKey: PQ_REVIEW ? "A".repeat(2645) + "A" : "A".repeat(40),
  targetEncryptPublicKey: PQ_REVIEW ? "B".repeat(1578) + "A" : "B".repeat(40),
  targetFingerprint: "A".repeat(43),
  issuedAt: 1_700_000_000_000,
  expiresAt: 1_700_000_300_000,
};

const approver = {
  id: "33333333-3333-4333-8333-333333333333",
  signPublicKey: PQ_REVIEW ? "C".repeat(2645) + "A" : "C".repeat(40),
  encryptPublicKey: PQ_REVIEW ? "D".repeat(1578) + "A" : "D".repeat(40),
  keyFingerprint: `${"E".repeat(42)}A`,
};
const envelope = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };
const grant: DeviceKeyGrant = {
  id: "44444444-4444-4444-8444-444444444444",
  targetDeviceId: request.targetDeviceId,
  approverDeviceId: approver.id,
  approverKind: "device",
  accessKeyVersion: 1,
  ephemeralPublicKey: PQ_REVIEW ? "VQ2_" + "F".repeat(1450) + "A" : "F".repeat(40),
  wrappedKey: envelope,
  signature: "A".repeat(PQ_REVIEW ? 4498 : 86),
  createdAt: request.issuedAt,
};
const keys: KeyResponse = {
  bundle: {
    v: 1,
    id: request.userId,
    kdf: null,
    vaults: [
      {
        keyVersion: 1,
        master: envelope,
        recovery: envelope,
        id: "55555555-5555-4555-8555-555555555555",
        kind: "notes",
        previous: [],
      },
    ],
    passkeyAccess: { v: 1, keyVersion: 1, recovery: envelope, credentials: [] },
  },
  version: 1,
};

const expectedRequestMac = PQ_REVIEW
  ? "-NvG4bwFV-trrGT6QfNg3zoQJ68b5oYrM6DJqywujMM"
  : "xFGsk_fiERd3oZCJzdHNtiSy28mnD-Q1J1Nkt-dqlO0";
const alternateTargetEncryptPublicKey = PQ_REVIEW ? approver.encryptPublicKey : "C".repeat(40);
const expectedConfirmationMac = PQ_REVIEW
  ? "1iAiP8XVnjBSKDCu4AxUSQqn2d74G99t5tSy8w7uSNs"
  : "GhsBKGOkSzRFIMtvqXs-fMfOC3ZA8VHB5dvjS6rCSX8";
const expectedNestedConfirmationMac = PQ_REVIEW
  ? "xhJWK3D4r8trNOjBxI5jPF3IFIqopbkgTm8fOU_bYoA"
  : "yzmNyfTPtVi1k4p9oKFt42e2nk2aYaQeIPAGw7FUWrs";

// Fixed byte-level vectors independently calculated with RFC 5869 HMAC-SHA-256.
// Public key strings here exercise transcript encoding, not elliptic-curve validation.
it("authenticates a fixed request and rejects another secret or target key", async () => {
  expect(await signApprovalRequest(secret, request)).toBe(expectedRequestMac);
  expect(await verifyApprovalRequestMac(secret, request, expectedRequestMac)).toBe(true);
  expect(await verifyApprovalRequestMac("A".repeat(43), request, expectedRequestMac)).toBe(false);
  expect(
    await verifyApprovalRequestMac(
      secret,
      {
        ...request,
        targetEncryptPublicKey: alternateTargetEncryptPublicKey,
      },
      expectedRequestMac,
    ),
  ).toBe(false);
});

it("authenticates the confirmation and detects key bundle or Grant changes", async () => {
  const input = { request, approver, grant, keys };
  await expect(
    signApprovalConfirmation(secret, {
      ...input,
      grant: { ...grant, accessKeyVersion: grant.accessKeyVersion + 1 },
    }),
  ).rejects.toThrow("端末承認の対象または鍵世代が一致しません");
  const mac = expectedConfirmationMac;
  expect(await signApprovalConfirmation(secret, input)).toBe(mac);
  expect(await verifyApprovalConfirmationMac(secret, input, mac)).toBe(true);
  expect(
    await verifyApprovalConfirmationMac(secret, { ...input, keys: { ...keys, version: 2 } }, mac),
  ).toBe(false);
  expect(
    await verifyApprovalConfirmationMac(
      secret,
      { ...input, grant: { ...grant, signature: "B" + "A".repeat(grant.signature.length - 1) } },
      mac,
    ),
  ).toBe(false);
  expect(await verifyApprovalRequestMac(secret, request, mac)).toBe(false);
});

it("rejects invalid request lifetime and noncanonical base64url", async () => {
  await expect(
    signApprovalRequest(secret, { ...request, expiresAt: request.expiresAt + 1 }),
  ).rejects.toThrow(expect.objectContaining({ name: "ValiError" }));
  await expect(signApprovalRequest(`${secret.slice(0, -1)}9`, request)).rejects.toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );
});

it("normalizes nested histories, credentials, and omitted optional/default fields", async () => {
  const previousEnvelope = { data: "B".repeat(64), iv: "B".repeat(16), v: 1 as const };
  const notes = keys.bundle.vaults[0];
  const nestedKeys: KeyResponse = {
    version: 2,
    bundle: {
      passkeyAccess: {
        credentials: [{ key: previousEnvelope, id: "credential" }],
        recovery: envelope,
        v: 1,
      },
      vaults: [
        {
          ...notes,
          previous: [{ recovery: previousEnvelope, master: previousEnvelope, keyVersion: 1 }],
          keyVersion: 2,
        },
        {
          kind: "passwords",
          id: "66666666-6666-4666-8666-666666666666",
          recovery: envelope,
          master: envelope,
          keyVersion: 1,
          previous: [],
        },
      ],
      kdf: null,
      id: request.userId,
      v: 1,
    },
  };
  const input = { request, approver, grant, keys: nestedKeys };
  const mac = expectedNestedConfirmationMac;
  expect(await signApprovalConfirmation(secret, input)).toBe(mac);
  const normalized = {
    ...nestedKeys,
    bundle: {
      ...nestedKeys.bundle,
      vaults: nestedKeys.bundle.vaults.map((vault) => ({
        keyVersion: vault.keyVersion,
        master: vault.master,
        recovery: vault.recovery,
        id: vault.id,
        kind: vault.kind,
        previous: vault.previous,
      })),
    },
  };
  expect(await signApprovalConfirmation(secret, { ...input, keys: normalized })).toBe(mac);
  const changedKeys = {
    ...nestedKeys,
    bundle: {
      ...nestedKeys.bundle,
      vaults: [{ ...nestedKeys.bundle.vaults[0], previous: [] }, nestedKeys.bundle.vaults[1]],
    },
  };
  expect(await verifyApprovalConfirmationMac(secret, { ...input, keys: changedKeys }, mac)).toBe(
    false,
  );
});
