import { expect, it } from "vite-plus/test";
import {
  attachmentSchema,
  backupSchema,
  conflictSchema,
  deviceGrantAAD,
  deviceGrantClaimResponseSchema,
  deviceGrantSignTranscript,
  deviceKeyGrantSchema,
  deviceProofSchema,
  deviceProofTranscript,
  deviceRecoveryTranscript,
  deviceSchema,
  deviceSocketMessageSchema,
  encryptedItemSchema,
  envelopeSchema,
  eventSchema,
  formatVerificationCode,
  idSchema,
  kdfSchema,
  keyBundleSchema,
  loginOptionsResponseSchema,
  mutationSchema,
  navigationEvent,
  normalizeVerificationCode,
  passkeySummarySchema,
  pullSchema,
  preservesPasskeyAccess,
  reauthOptionsResponseSchema,
  recoveryRegistrationTranscript,
  registerOptionsResponseSchema,
  requireValue,
  sessionSchema,
  syncStatusSchema,
  vaultKeySchema,
} from "./index";
import legacy from "../../../tests/fixtures/legacy-backup.json";
import { encryptedItem, syncEvent } from "../../../tests/fixtures/encrypted";
it("projects independently encrypted navigation and preserves the legacy wire shape", () => {
  const item = encryptedItem();
  const legacyEvent = syncEvent(item);
  expect(navigationEvent(legacyEvent)).toEqual(legacyEvent);
  const event = syncEvent({ ...item, navigation: item.wrappedKey });
  expect(navigationEvent(event)).toEqual({
    cursor: event.cursor,
    version: event.version,
    page: {
      id: item.id,
      vaultId: item.vaultId,
      keyVersion: item.keyVersion,
      deleted: item.deleted,
      navigation: item.wrappedKey,
    },
  });
});
it.each([null, undefined, "", "abc", 0, [], {}, "00000000-0000-0000-0000-00000000000g"])(
  "rejects invalid UUID %j",
  (value) => expect(idSchema.safeParse(value).success).toBe(false),
);
it("accepts an authentic legacy bundle and supplies missing key history", () => {
  expect(keyBundleSchema.parse(legacy.bundle)).toEqual(legacy.bundle);
  const { previous: _previous, ...vault } = legacy.bundle.vaults[0];
  expect(vaultKeySchema.parse(vault).previous).toEqual([]);
  expect(kdfSchema.parse(legacy.bundle.kdf)).toEqual(legacy.bundle.kdf);
});
it("requires a coherent passkey bundle and protects its recovery wrap", () => {
  const key = { v: 1, iv: "A".repeat(16), data: "A".repeat(64) };
  const passkeyAccess = { v: 1, recovery: key, credentials: [{ id: "credential", key }] };
  const enabled = keyBundleSchema.parse({ ...legacy.bundle, kdf: null, passkeyAccess });
  expect(keyBundleSchema.safeParse({ ...legacy.bundle, passkeyAccess }).success).toBe(false);
  expect(keyBundleSchema.safeParse({ ...legacy.bundle, kdf: null }).success).toBe(false);
  expect(
    keyBundleSchema.safeParse({
      ...enabled,
      passkeyAccess: {
        ...passkeyAccess,
        credentials: [...passkeyAccess.credentials, ...passkeyAccess.credentials],
      },
    }).success,
  ).toBe(false);
  const next = keyBundleSchema.parse({
    ...enabled,
    passkeyAccess: { ...passkeyAccess, recovery: { ...key, iv: "B".repeat(16) } },
  });
  expect(preservesPasskeyAccess(enabled, next)).toBe(false);
  expect(preservesPasskeyAccess(enabled, keyBundleSchema.parse(legacy.bundle))).toBe(false);
});
it("requires exactly one notes vault and distinct vault IDs and kinds", () => {
  const [notes, retired] = legacy.bundle.vaults;
  for (const vaults of [
    [],
    [retired],
    [notes, notes],
    [notes, { ...retired, id: notes.id }],
    [notes, { ...retired, kind: "notes" }],
    [notes, retired, { ...notes, id: crypto.randomUUID() }],
  ])
    expect(keyBundleSchema.safeParse({ ...legacy.bundle, vaults }).success).toBe(false);
  expect(keyBundleSchema.safeParse({ ...legacy.bundle, vaults: [notes] }).success).toBe(true);
});
it.each([
  { v: 2 },
  { iv: "A".repeat(15) },
  { iv: "A".repeat(17) },
  { data: "" },
  { data: "AA==" },
  { data: "a+b/" },
  { data: null },
  { data: "a b" },
])("rejects malformed envelopes %j", (change) => {
  expect(envelopeSchema.safeParse({ ...encryptedItem().content, ...change }).success).toBe(false);
});
it.each([
  { keyVersion: 0 },
  { keyVersion: -1 },
  { keyVersion: 1.5 },
  { updatedAt: -1 },
  { updatedAt: 0.1 },
  { updatedAt: Infinity },
  { cryptoVersion: 2 },
  { deleted: "false" },
  { vaultId: "" },
  { revisionId: null },
])("rejects invalid encrypted item metadata %j", (change) => {
  expect(encryptedItemSchema.safeParse({ ...encryptedItem(), ...change }).success).toBe(false);
});
it("accepts the page ciphertext limit and rejects one byte beyond it", () => {
  const item = encryptedItem({ updatedAt: 0 });
  expect(
    encryptedItemSchema.parse({
      ...item,
      content: { ...item.content, data: "A".repeat(1_000_000) },
    }).updatedAt,
  ).toBe(0);
  expect(
    encryptedItemSchema.safeParse({
      ...item,
      content: { ...item.content, data: "A".repeat(1_000_001) },
    }).success,
  ).toBe(false);
});
it("binds mutations and sync events to the exact revision and validates version boundaries", () => {
  const item = encryptedItem();
  const mutation = { id: item.revisionId, baseVersion: 0, item };
  expect(mutationSchema.parse(mutation)).toEqual(mutation);
  expect(eventSchema.parse(syncEvent(item))).toEqual(syncEvent(item));
  for (const baseVersion of [-1, 0.5, NaN, Infinity])
    expect(mutationSchema.safeParse({ ...mutation, baseVersion }).success).toBe(false);
  expect(mutationSchema.safeParse({ ...mutation, id: crypto.randomUUID() }).success).toBe(false);
  for (const change of [
    { cursor: 0 },
    { version: 0 },
    { version: 1.5 },
    { mutationId: crypto.randomUUID() },
  ])
    expect(eventSchema.safeParse({ ...syncEvent(item), ...change }).success).toBe(false);
  expect(pullSchema.parse({ events: [], cursor: 0, more: false })).toEqual({
    events: [],
    cursor: 0,
    more: false,
  });
  expect(conflictSchema.parse({ item, version: 1 })).toEqual({ item, version: 1 });
  expect(conflictSchema.safeParse({ item, version: 0 }).success).toBe(false);
});
it.each([
  [0, true],
  [1, true],
  [-1, false],
  [1.5, false],
] as const)("validates selected page version %s in a sync status", (version, accepted) => {
  expect(
    syncStatusSchema.safeParse({
      type: "status",
      cursor: 0,
      keys: "0".repeat(64),
      workspaces: "0".repeat(64),
      page: { id: legacy.items[0].id, version },
    }).success,
  ).toBe(accepted);
});
it("validates backup format and limits while accepting empty collections", () => {
  expect(backupSchema.parse({ ...legacy, items: [], attachments: [] }).items).toEqual([]);
  for (const change of [
    { format: "other" },
    { version: 2 },
    { manifest: null },
    { items: Array(10001).fill(legacy.items[0]) },
  ])
    expect(backupSchema.safeParse({ ...legacy, ...change }).success).toBe(false);
  const item = encryptedItem();
  expect(attachmentSchema.safeParse({ ...item, keyVersion: 0 }).success).toBe(false);
});
it("accepts backups with more than 1000 attachments and still validates each attachment", () => {
  const asset = {
    id: crypto.randomUUID(),
    vaultId: legacy.bundle.vaults[0].id,
    keyVersion: 1,
    wrappedKey: legacy.manifest,
    content: legacy.manifest,
  };
  const attachments = Array.from({ length: 1001 }, () => ({ ...asset }));
  expect(backupSchema.parse({ ...legacy, attachments }).attachments).toHaveLength(1001);
  attachments[1000] = { ...asset, keyVersion: 0 };
  expect(backupSchema.safeParse({ ...legacy, attachments }).success).toBe(false);
});
it("accepts all device states and rejects unrecognized states and oversized names", () => {
  const device = { id: crypto.randomUUID(), name: "", createdAt: 0, lastSeenAt: 0 };
  for (const status of ["pending", "approved", "revoked", "rejected"])
    expect(deviceSchema.parse({ ...device, status }).status).toBe(status);
  for (const change of [{ status: "unknown" }, { status: "approved", name: "A".repeat(101) }])
    expect(deviceSchema.safeParse({ ...device, ...change }).success).toBe(false);
});

it("supports PRF-optional passkeyAccess and single-step VAK rotation in preservesPasskeyAccess", () => {
  const key = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };
  const noPrf = keyBundleSchema.parse({
    ...legacy.bundle,
    kdf: null,
    passkeyAccess: { v: 1, keyVersion: 1, recovery: key, credentials: [] },
  });
  expect(noPrf.passkeyAccess?.credentials).toEqual([]);
  const rotated = keyBundleSchema.parse({
    ...noPrf,
    passkeyAccess: {
      v: 1,
      keyVersion: 2,
      recovery: { ...key, iv: "B".repeat(16) },
      credentials: [],
    },
  });
  const skipped = keyBundleSchema.parse({
    ...noPrf,
    passkeyAccess: { v: 1, keyVersion: 3, recovery: key, credentials: [] },
  });
  expect(preservesPasskeyAccess(noPrf, rotated)).toBe(true);
  expect(preservesPasskeyAccess(noPrf, skipped)).toBe(false);
});

it("formats verification codes without ambiguous characters and validates device auth schemas", () => {
  const fp = "A".repeat(43);
  const code = formatVerificationCode(fp);
  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){3}$/);
  expect(normalizeVerificationCode(` ${code.toLowerCase()} `)).toBe(code.replaceAll("-", ""));
  expect(() => formatVerificationCode("invalid")).toThrow();

  const deviceId = crypto.randomUUID();
  const pub = "A".repeat(64);
  const sig = "B".repeat(86);
  expect(
    deviceProofSchema.parse({
      deviceId,
      signPublicKey: pub,
      encryptPublicKey: pub,
      signature: sig,
    }),
  ).toBeTruthy();
  const grant = deviceKeyGrantSchema.parse({
    id: crypto.randomUUID(),
    targetDeviceId: deviceId,
    approverDeviceId: deviceId,
    approverKind: "device",
    accessKeyVersion: 1,
    ephemeralPublicKey: pub,
    wrappedKey: legacy.manifest,
    signature: sig,
    createdAt: 1,
  });
  expect(
    deviceGrantClaimResponseSchema.parse({
      grant,
      approverSignPublicKey: pub,
      recoveryPublicKey: null,
      targetSignPublicKey: pub,
      targetEncryptPublicKey: pub,
    }).grant.id,
  ).toBe(grant.id);
  expect(
    sessionSchema.parse({
      approved: true,
      userId: crypto.randomUUID(),
      deviceId,
      deviceKeyEnrolled: true,
      hasGrant: false,
      hasRecoveryKey: true,
      keyFingerprint: fp,
    }).hasRecoveryKey,
  ).toBe(true);
  expect(
    passkeySummarySchema.parse({
      id: "cred-1",
      unlocks: false,
      name: "MacBook",
      deviceType: "multiDevice",
      backedUp: true,
      createdAt: 10,
      lastUsedAt: null,
    }).deviceType,
  ).toBe("multiDevice");
  expect(
    loginOptionsResponseSchema.parse({ challenge: "c", deviceId, newDevice: true }).newDevice,
  ).toBe(true);
  expect(
    registerOptionsResponseSchema.parse({
      challenge: "c",
      rp: { name: "Veylo" },
      user: { id: "u", name: "u", displayName: "u" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      deviceId,
    }).deviceId,
  ).toBe(deviceId);
  expect(
    reauthOptionsResponseSchema.parse({ challenge: "c", deviceId, enrollDeviceKey: true })
      .enrollDeviceKey,
  ).toBe(true);
  expect(
    deviceProofTranscript({
      purpose: "login",
      challenge: "c",
      deviceId,
      signPublicKey: pub,
      encryptPublicKey: pub,
    }),
  ).toContain('"login"');
  const aad = deviceGrantAAD({
    grantId: grant.id,
    userId: deviceId,
    approverDeviceId: deviceId,
    approverKind: "device",
    approverSignPublicKey: pub,
    targetDeviceId: deviceId,
    ephemeralPublicKey: pub,
    targetSignPublicKey: pub,
    targetEncryptPublicKey: pub,
    accessKeyVersion: 1,
  });
  expect(aad).toContain("device-grant-aad");
  expect(aad).toContain('"device"');
  expect(aad).toContain(pub);
  const sigTranscript = deviceGrantSignTranscript({
    grantId: grant.id,
    userId: deviceId,
    approverDeviceId: deviceId,
    approverKind: "device",
    approverSignPublicKey: pub,
    targetDeviceId: deviceId,
    targetSignPublicKey: pub,
    targetEncryptPublicKey: pub,
    ephemeralPublicKey: pub,
    wrappedKey: envelopeSchema.parse(legacy.manifest),
    accessKeyVersion: 1,
    createdAt: 1,
  });
  expect(sigTranscript).toContain("device-grant-sig");
  expect(sigTranscript).toContain('"device"');
  expect(
    deviceRecoveryTranscript({
      challenge: "c",
      userId: deviceId,
      deviceId,
      signPublicKey: pub,
      encryptPublicKey: pub,
      revokeOtherDevices: true,
    }),
  ).toContain("device-recover");
  expect(
    recoveryRegistrationTranscript({
      challenge: "c",
      userId: deviceId,
      deviceId,
      recoveryPublicKey: fp,
    }),
  ).toContain("register-recovery");

  expect(
    deviceSocketMessageSchema.parse({ type: "status", role: "approved", hasPending: true }),
  ).toEqual({
    type: "status",
    role: "approved",
    hasPending: true,
  });
  expect(
    deviceSocketMessageSchema.parse({ type: "status", role: "pending", status: "pending" }),
  ).toEqual({
    type: "status",
    role: "pending",
    status: "pending",
  });
  expect(deviceSocketMessageSchema.parse({ type: "devices", hasPending: false })).toEqual({
    type: "devices",
    hasPending: false,
  });
  expect(deviceSocketMessageSchema.parse({ type: "approval", status: "approved" })).toEqual({
    type: "approval",
    status: "approved",
  });
  expect(deviceSocketMessageSchema.safeParse({ type: "approval", status: "pending" }).success).toBe(
    false,
  );
  expect(deviceSocketMessageSchema.safeParse({ type: "unknown" }).success).toBe(false);
});

it("requires a value without rejecting falsey data", () => {
  expect(requireValue(0)).toBe(0);
  expect(() => requireValue(null)).toThrow("必要なデータがありません");
});
