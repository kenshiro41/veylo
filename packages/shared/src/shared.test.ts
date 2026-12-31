import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import { encryptedItem, syncEvent } from "../../../tests/fixtures/encrypted";
import legacy from "../../../tests/fixtures/legacy-backup.json";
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
  preservesRecoveryKeys,
  workspaceFingerprint,
  reauthOptionsResponseSchema,
  recoveryRegistrationTranscript,
  registerOptionsResponseSchema,
  requireValue,
  sessionSchema,
  syncStatusSchema,
  vaultKeySchema,
} from "./index";
it("projects independently encrypted navigation and preserves the legacy wire shape", () => {
  const item = encryptedItem();
  const legacyEvent = syncEvent(item);
  expect(navigationEvent(legacyEvent)).toStrictEqual(legacyEvent);
  const terminal = syncEvent({
    ...item,
    deleted: true,
    navigation: { ...item.wrappedKey, purged: true },
  });
  expect(navigationEvent(terminal)).toStrictEqual(terminal);
  const event = syncEvent({ ...item, navigation: item.wrappedKey });
  expect(navigationEvent(event)).toStrictEqual({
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
it.for([null, undefined, "", "abc", 0, [], {}, "00000000-0000-0000-0000-00000000000g"])(
  "rejects invalid UUID %j",
  (value) => expect(v.safeParse(idSchema, value).success).toBe(false),
);
it("accepts an authentic legacy bundle and supplies missing key history", () => {
  expect(v.parse(keyBundleSchema, legacy.bundle)).toStrictEqual(legacy.bundle);
  const { previous: _previous, ...vault } = legacy.bundle.vaults[0];
  expect(v.parse(vaultKeySchema, vault).previous).toStrictEqual([]);
  expect(v.parse(kdfSchema, legacy.bundle.kdf)).toStrictEqual(legacy.bundle.kdf);
  for (const change of [{ memory: 65535 }, { iterations: 2 }, { parallelism: 2 }]) {
    expect(v.safeParse(kdfSchema, { ...legacy.bundle.kdf, ...change }).success).toBe(false);
  }
});
it("requires a coherent passkey bundle and protects its recovery wrap", () => {
  const key = { v: 1, iv: "A".repeat(16), data: "A".repeat(64) };
  const passkeyAccess = { v: 1, recovery: key, credentials: [{ id: "credential", key }] };
  const enabled = v.parse(keyBundleSchema, { ...legacy.bundle, kdf: null, passkeyAccess });
  expect(v.safeParse(keyBundleSchema, { ...legacy.bundle, passkeyAccess }).success).toBe(false);
  expect(v.safeParse(keyBundleSchema, { ...legacy.bundle, kdf: null }).success).toBe(false);
  expect(
    v.safeParse(keyBundleSchema, {
      ...enabled,
      passkeyAccess: {
        ...passkeyAccess,
        credentials: [...passkeyAccess.credentials, ...passkeyAccess.credentials],
      },
    }).success,
  ).toBe(false);
  const next = v.parse(keyBundleSchema, {
    ...enabled,
    passkeyAccess: { ...passkeyAccess, recovery: { ...key, iv: "B".repeat(16) } },
  });
  expect(preservesPasskeyAccess(enabled, next)).toBe(false);
  expect(preservesPasskeyAccess(enabled, v.parse(keyBundleSchema, legacy.bundle))).toBe(false);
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
  ]) {
    expect(v.safeParse(keyBundleSchema, { ...legacy.bundle, vaults }).success).toBe(false);
  }
  expect(v.safeParse(keyBundleSchema, { ...legacy.bundle, vaults: [notes] }).success).toBe(true);
});
it.for([
  { v: 2 },
  { iv: "A".repeat(15) },
  { iv: "A".repeat(17) },
  { data: "" },
  { data: "AA==" },
  { data: "a+b/" },
  { data: null },
  { data: "a b" },
])("rejects malformed envelopes %j", (change) => {
  expect(v.safeParse(envelopeSchema, { ...encryptedItem().content, ...change }).success).toBe(
    false,
  );
});
it.for([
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
  expect(v.safeParse(encryptedItemSchema, { ...encryptedItem(), ...change }).success).toBe(false);
});
it("accepts the page ciphertext limit and rejects one byte beyond it", () => {
  const item = encryptedItem({ updatedAt: 0 });
  expect(
    v.parse(encryptedItemSchema, {
      ...item,
      content: { ...item.content, data: "A".repeat(1_000_000) },
    }).updatedAt,
  ).toBe(0);
  expect(
    v.safeParse(encryptedItemSchema, {
      ...item,
      content: { ...item.content, data: "A".repeat(1_000_001) },
    }).success,
  ).toBe(false);
});
it("binds mutations and sync events to the exact revision and validates version boundaries", () => {
  const item = encryptedItem();
  const mutation = { id: item.revisionId, baseVersion: 0, item };
  expect(v.parse(mutationSchema, mutation)).toStrictEqual(mutation);
  expect(v.parse(eventSchema, syncEvent(item))).toStrictEqual(syncEvent(item));
  for (const baseVersion of [-1, 0.5, NaN, Infinity]) {
    expect(v.safeParse(mutationSchema, { ...mutation, baseVersion }).success).toBe(false);
  }
  expect(v.safeParse(mutationSchema, { ...mutation, id: crypto.randomUUID() }).success).toBe(false);
  for (const change of [
    { cursor: 0 },
    { version: 0 },
    { version: 1.5 },
    { mutationId: crypto.randomUUID() },
  ]) {
    expect(v.safeParse(eventSchema, { ...syncEvent(item), ...change }).success).toBe(false);
  }
  expect(v.parse(pullSchema, { events: [], cursor: 0, more: false })).toStrictEqual({
    events: [],
    cursor: 0,
    more: false,
  });
  expect(v.parse(conflictSchema, { item, version: 1 })).toStrictEqual({ item, version: 1 });
  expect(v.safeParse(conflictSchema, { item, version: 0 }).success).toBe(false);
});
it.for([
  [0, true],
  [1, true],
  [-1, false],
  [1.5, false],
] as const)("validates selected page version %s in a sync status", ([version, accepted]) => {
  expect(
    v.safeParse(syncStatusSchema, {
      type: "status",
      cursor: 0,
      keys: "0".repeat(64),
      workspaces: "0".repeat(64),
      page: { id: legacy.items[0].id, version },
    }).success,
  ).toBe(accepted);
});
it("validates backup format and limits while accepting empty collections", () => {
  expect(v.parse(backupSchema, { ...legacy, items: [], attachments: [] }).items).toStrictEqual([]);
  for (const change of [
    { format: "other" },
    { version: 2 },
    { manifest: null },
    { items: Array(10001).fill(legacy.items[0]) },
  ]) {
    expect(v.safeParse(backupSchema, { ...legacy, ...change }).success).toBe(false);
  }
  const item = encryptedItem();
  expect(v.safeParse(attachmentSchema, { ...item, keyVersion: 0 }).success).toBe(false);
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
  expect(v.parse(backupSchema, { ...legacy, attachments }).attachments).toHaveLength(1001);
  attachments[1000] = { ...asset, keyVersion: 0 };
  expect(v.safeParse(backupSchema, { ...legacy, attachments }).success).toBe(false);
});
it("accepts all device states and rejects unrecognized states and oversized names", () => {
  const device = { id: crypto.randomUUID(), name: "", createdAt: 0, lastSeenAt: 0 };
  for (const status of ["pending", "approved", "revoked", "rejected"]) {
    expect(v.parse(deviceSchema, { ...device, status }).status).toBe(status);
  }
  for (const change of [{ status: "unknown" }, { status: "approved", name: "A".repeat(101) }]) {
    expect(v.safeParse(deviceSchema, { ...device, ...change }).success).toBe(false);
  }
});

it("supports PRF-optional passkeyAccess and single-step VAK rotation in preservesPasskeyAccess", () => {
  const key = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };
  const noPrf = v.parse(keyBundleSchema, {
    ...legacy.bundle,
    kdf: null,
    passkeyAccess: { v: 1, keyVersion: 1, recovery: key, credentials: [] },
  });
  expect(noPrf.passkeyAccess?.credentials).toStrictEqual([]);
  const rotated = v.parse(keyBundleSchema, {
    ...noPrf,
    passkeyAccess: {
      v: 1,
      keyVersion: 2,
      recovery: { ...key, iv: "B".repeat(16) },
      credentials: [],
    },
  });
  const skipped = v.parse(keyBundleSchema, {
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
  expect(() => formatVerificationCode("invalid")).toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );

  const deviceId = crypto.randomUUID();
  const pub = "A".repeat(64);
  const sig = "B".repeat(86);
  expect(
    v.parse(deviceProofSchema, {
      deviceId,
      signPublicKey: pub,
      encryptPublicKey: pub,
      signature: sig,
    }),
  ).toBeTruthy();
  const grant = v.parse(deviceKeyGrantSchema, {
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
    v.parse(deviceGrantClaimResponseSchema, {
      grant,
      approverSignPublicKey: pub,
      recoveryPublicKey: null,
      targetSignPublicKey: pub,
      targetEncryptPublicKey: pub,
    }).grant.id,
  ).toBe(grant.id);
  expect(
    v.parse(sessionSchema, {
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
    v.parse(passkeySummarySchema, {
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
    v.parse(loginOptionsResponseSchema, { challenge: "c", deviceId, newDevice: true }).newDevice,
  ).toBe(true);
  expect(
    v.parse(registerOptionsResponseSchema, {
      challenge: "c",
      rp: { name: "Veylo" },
      user: { id: "u", name: "u", displayName: "u" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      deviceId,
      expiresInMs: 300000,
    }).deviceId,
  ).toBe(deviceId);
  expect(
    v.parse(reauthOptionsResponseSchema, { challenge: "c", deviceId, enrollDeviceKey: true })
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
    wrappedKey: v.parse(envelopeSchema, legacy.manifest),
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
    v.parse(deviceSocketMessageSchema, { type: "status", role: "approved", hasPending: true }),
  ).toStrictEqual({
    type: "status",
    role: "approved",
    hasPending: true,
  });
  expect(
    v.parse(deviceSocketMessageSchema, { type: "status", role: "pending", status: "pending" }),
  ).toStrictEqual({
    type: "status",
    role: "pending",
    status: "pending",
  });
  expect(v.parse(deviceSocketMessageSchema, { type: "devices", hasPending: false })).toStrictEqual({
    type: "devices",
    hasPending: false,
  });
  expect(
    v.parse(deviceSocketMessageSchema, { type: "approval", status: "approved" }),
  ).toStrictEqual({
    type: "approval",
    status: "approved",
  });
  expect(
    v.safeParse(deviceSocketMessageSchema, { type: "approval", status: "pending" }).success,
  ).toBe(false);
  expect(v.safeParse(deviceSocketMessageSchema, { type: "unknown" }).success).toBe(false);
});

it("requires a value without rejecting falsey data", () => {
  expect(requireValue(0)).toBe(0);
  expect(() => requireValue(null)).toThrow("必要なデータがありません");
});

it("rejects duplicate or out-of-range previous keyVersions, duplicate vault IDs, and extra injected vaults", () => {
  const [notes, retired] = legacy.bundle.vaults;
  const currentWrapped = { keyVersion: 2, master: notes.master, recovery: notes.recovery };
  const prevOne = { keyVersion: 1, master: notes.master, recovery: notes.recovery };
  const prevTwo = { keyVersion: 2, master: notes.master, recovery: notes.recovery };
  const prevThree = { keyVersion: 3, master: notes.master, recovery: notes.recovery };

  expect(
    v.safeParse(vaultKeySchema, { ...notes, keyVersion: 2, previous: [prevOne] }).success,
  ).toBe(true);
  expect(
    v.safeParse(vaultKeySchema, { ...notes, keyVersion: 1, previous: [prevOne] }).success,
  ).toBe(false);
  expect(
    v.safeParse(vaultKeySchema, { ...notes, keyVersion: 2, previous: [prevTwo] }).success,
  ).toBe(false);
  expect(
    v.safeParse(vaultKeySchema, { ...notes, keyVersion: 2, previous: [prevThree] }).success,
  ).toBe(false);
  expect(
    v.safeParse(vaultKeySchema, { ...notes, keyVersion: 2, previous: [prevOne, prevOne] }).success,
  ).toBe(false);

  const notesOnly = v.parse(keyBundleSchema, { ...legacy.bundle, vaults: [notes] });
  const injected = v.parse(keyBundleSchema, {
    ...legacy.bundle,
    vaults: [notes, { ...retired, id: crypto.randomUUID() }],
  });
  expect(preservesRecoveryKeys(notesOnly, injected)).toBe(false);

  const validRotated = v.parse(keyBundleSchema, {
    ...legacy.bundle,
    vaults: [{ ...notes, ...currentWrapped, previous: [prevOne] }],
  });
  expect(preservesRecoveryKeys(notesOnly, validRotated)).toBe(true);
  const rotatedVault = validRotated.vaults[0];
  const unparsedWithInvalidPrevious = {
    ...validRotated,
    vaults: [
      {
        ...rotatedVault,
        previous: [
          ...rotatedVault.previous,
          { keyVersion: 2, master: rotatedVault.master, recovery: rotatedVault.recovery },
        ],
      },
    ],
  };
  expect(preservesRecoveryKeys(notesOnly, unparsedWithInvalidPrevious)).toBe(false);

  const legacyBundle = v.parse(keyBundleSchema, legacy.bundle);
  const [parsedNotes, parsedRetired] = legacyBundle.vaults;
  expect(
    preservesRecoveryKeys(legacyBundle, {
      ...legacyBundle,
      vaults: [parsedNotes, { ...parsedRetired, id: parsedNotes.id }],
    }),
  ).toBe(false);
  const unparsedWithDuplicateVaultIds = {
    ...legacyBundle,
    vaults: [parsedNotes, parsedNotes],
  };
  expect(preservesRecoveryKeys(unparsedWithDuplicateVaultIds, unparsedWithDuplicateVaultIds)).toBe(
    false,
  );
});

it("computes an order-independent workspaceFingerprint while ignoring revoked workspaces", async () => {
  const ownerId = legacy.bundle.id;
  const metadata = v.parse(envelopeSchema, legacy.manifest);
  const first = {
    id: "00000000-0000-4000-8000-000000000001",
    ownerId,
    metadata,
  };
  const second = {
    id: "00000000-0000-4000-8000-000000000002",
    ownerId,
    metadata,
  };
  const revoked = {
    id: "00000000-0000-4000-8000-000000000003",
    ownerId,
    metadata,
    revoked: true,
  };
  const expected = await workspaceFingerprint([first, second]);
  expect(await workspaceFingerprint([second, first, revoked])).toBe(expected);
  expect(await workspaceFingerprint([first])).not.toBe(expected);
  expect(await workspaceFingerprint([first, second, { ...revoked, revoked: false }])).not.toBe(
    expected,
  );
  const changedMetadata = {
    ...metadata,
    data: flipFirstChar(metadata.data),
  };
  expect(await workspaceFingerprint([first, { ...second, metadata: changedMetadata }])).not.toBe(
    expected,
  );
});

function flipFirstChar(data: string) {
  return `${data[0] === "A" ? "B" : "A"}${data.slice(1)}`;
}
