import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import legacyJson from "../../../tests/fixtures/legacy-backup.json";
import {
  accountDisplayNameEnvelopeSchema,
  accountDisplayNameSchema,
  backupSchema,
  MAX_ACCOUNT_DISPLAY_NAME_CIPHERTEXT_LENGTH,
  type PasskeyResponse,
  sessionSchema,
} from "./index";
import {
  approveBodySchema,
  authVerifyBodySchema,
  claimGrantSchema,
  invitationTokenSchema,
  keysUpdateSchema,
  loginOptionsBodySchema,
  accountDisplayNameUpdateSchema,
  passkeyAddBodySchema,
  passkeyOptionsBodySchema,
  passkeyUnlockBodySchema,
  passkeyVerifyBodySchema,
  recoverVerifySchema,
  registerOptionsSchema,
  registerRecoveryVerifySchema,
  registerVerifySchema,
  selfGrantSchema,
  syncStreamSchema,
  syncWorkspaceSchema,
  turnstileVerifySchema,
  workspaceCreateSchema,
  workspaceInvitationCreateSchema,
  workspaceJoinSchema,
  workspaceMemberUpdateSchema,
  workspaceStopSharingSchema,
  workspaceUpdateSchema,
} from "./requests";

const { bundle, manifest } = v.parse(backupSchema, legacyJson);
const id = bundle.id;
const fingerprint = "A".repeat(43);
const deviceProof = {
  deviceId: id,
  signPublicKey: "B".repeat(88),
  encryptPublicKey: "C".repeat(88),
  signature: "D".repeat(86),
};
const grant = {
  id,
  targetDeviceId: id,
  approverDeviceId: id,
  approverKind: "device" as const,
  accessKeyVersion: 1,
  ephemeralPublicKey: deviceProof.encryptPublicKey,
  wrappedKey: manifest,
  signature: deviceProof.signature,
  createdAt: 0,
};
const response: PasskeyResponse = {
  id: "credential",
  rawId: "credential",
  type: "public-key",
  response: {},
  clientExtensionResults: {},
};
const access = { vaultId: bundle.vaults[0].id, keyVersion: 1, wrappedKey: manifest };
const invitation = { id, token: fingerprint };

it("preserves optional and explicitly null login device IDs", () => {
  expect(v.parse(loginOptionsBodySchema, { extra: true })).toEqual({});
  expect(v.parse(loginOptionsBodySchema, { expectedUserId: id, knownDeviceId: null })).toEqual({
    expectedUserId: id,
    knownDeviceId: null,
  });
  expect(v.parse(loginOptionsBodySchema, { knownDeviceId: id })).toEqual({ knownDeviceId: id });
  expect(v.safeParse(loginOptionsBodySchema, { expectedUserId: null }).success).toBe(false);
  expect(v.safeParse(loginOptionsBodySchema, { knownDeviceId: "invalid" }).success).toBe(false);
  expect(v.parse(registerOptionsSchema, { bundleId: id })).toEqual({ bundleId: id });
  expect(v.parse(registerOptionsSchema, { bundleId: id, displayName: "  仕事用  " })).toEqual({
    bundleId: id,
    displayName: "仕事用",
  });
  expect(() => v.parse(passkeyOptionsBodySchema, {})).toThrow();
  expect(() => v.parse(passkeyOptionsBodySchema, { expectedUserId: id })).toThrow();
  expect(() => v.parse(passkeyOptionsBodySchema, { expectedEncryptedDisplayName: null })).toThrow();
  expect(
    v.parse(passkeyOptionsBodySchema, {
      expectedUserId: id,
      expectedEncryptedDisplayName: null,
    }),
  ).toEqual({ expectedUserId: id, expectedEncryptedDisplayName: null });
  expect(
    v.parse(passkeyOptionsBodySchema, {
      displayName: "個人用",
      expectedUserId: id,
      expectedEncryptedDisplayName: null,
    }),
  ).toEqual({
    displayName: "個人用",
    expectedUserId: id,
    expectedEncryptedDisplayName: null,
  });
  const displayNameEnvelope = { ...manifest, data: "A".repeat(40) };
  const oversizedDisplayName = {
    ...manifest,
    data: "A".repeat(MAX_ACCOUNT_DISPLAY_NAME_CIPHERTEXT_LENGTH + 1),
  };
  expect(
    v.parse(accountDisplayNameUpdateSchema, {
      expectedUserId: id,
      encryptedDisplayName: displayNameEnvelope,
    }),
  ).toEqual({
    expectedUserId: id,
    encryptedDisplayName: displayNameEnvelope,
  });
  expect(
    v.safeParse(accountDisplayNameUpdateSchema, { encryptedDisplayName: displayNameEnvelope })
      .success,
  ).toBe(false);
  expect(
    v.safeParse(accountDisplayNameUpdateSchema, {
      expectedUserId: id,
      encryptedDisplayName: oversizedDisplayName,
    }).success,
  ).toBe(false);
  expect(
    v.safeParse(passkeyOptionsBodySchema, {
      expectedUserId: id,
      expectedEncryptedDisplayName: displayNameEnvelope,
    }).success,
  ).toBe(true);
  expect(
    v.safeParse(passkeyOptionsBodySchema, {
      expectedUserId: id,
      expectedEncryptedDisplayName: oversizedDisplayName,
    }).success,
  ).toBe(false);
  expect(
    v.safeParse(accountDisplayNameEnvelopeSchema, { ...manifest, data: "A".repeat(22) }).success,
  ).toBe(false);
  expect(
    v.safeParse(sessionSchema, {
      approved: true,
      userId: id,
      deviceId: id,
      encryptedDisplayName: oversizedDisplayName,
    }).success,
  ).toBe(false);
  expect(v.safeParse(accountDisplayNameSchema, "a".repeat(64)).success).toBe(true);
  for (const invalid of [
    "",
    "   ",
    "\u3000",
    "a".repeat(65),
    "alice\nbob",
    "alice\tbob",
    "alice\rbob",
    "alice\u0000bob",
    "alice\u007fbob",
    "alice\u202ebob",
    "alice\u2028bob",
  ]) {
    expect(v.safeParse(accountDisplayNameSchema, invalid).success).toBe(false);
    expect(v.safeParse(registerOptionsSchema, { bundleId: id, displayName: invalid }).success).toBe(
      false,
    );
    expect(
      v.safeParse(passkeyOptionsBodySchema, {
        displayName: invalid,
        expectedUserId: id,
        expectedEncryptedDisplayName: null,
      }).success,
    ).toBe(false);
  }
  expect(v.safeParse(registerOptionsSchema, { bundleId: null }).success).toBe(false);
});

it("keeps WebAuthn JSON opaque until ceremony verification", () => {
  const schema = authVerifyBodySchema<PasskeyResponse>();
  expect(v.parse(schema, { response, deviceProof })).toEqual({ response, deviceProof });
  expect(v.safeParse(schema, { response: {}, deviceProof }).success).toBe(true);
  for (const invalid of [null, [], "response", 0]) {
    expect(v.safeParse(schema, { response: invalid, deviceProof }).success).toBe(false);
  }
  expect(v.safeParse(schema, { response, deviceProof: {} }).success).toBe(false);
});

it("preserves the registration bundle refinement and trimmed passkey name", () => {
  const schema = registerVerifySchema<PasskeyResponse>();
  const synced = {
    ...bundle,
    kdf: null,
    passkeyAccess: {
      v: 1 as const,
      recovery: { ...manifest, data: "A".repeat(64) },
      credentials: [],
    },
  };
  const input = {
    response,
    bundle: synced,
    deviceProof,
    recoveryPublicKey: fingerprint,
    deviceGrant: grant,
    passkeyName: " Browser ",
  };
  expect(v.parse(schema, input)).toEqual({ ...input, passkeyName: "Browser" });
  expect(v.safeParse(schema, { ...input, bundle }).success).toBe(false);
  expect(v.safeParse(schema, { ...input, passkeyName: null }).success).toBe(false);
  expect(v.safeParse(schema, { ...input, passkeyName: "x".repeat(101) }).success).toBe(false);
  expect(
    v.safeParse(schema, {
      ...input,
      encryptedDisplayName: { ...manifest, data: "A".repeat(40) },
    }).success,
  ).toBe(true);
  expect(
    v.safeParse(schema, {
      ...input,
      encryptedDisplayName: {
        ...manifest,
        data: "A".repeat(MAX_ACCOUNT_DISPLAY_NAME_CIPHERTEXT_LENGTH + 1),
      },
    }).success,
  ).toBe(false);
});

it("preserves raw and wrapped passkey requests and validates unlock inputs", () => {
  const dispatch = passkeyVerifyBodySchema<PasskeyResponse>();
  expect(v.parse(dispatch, response)).toEqual(response);
  const input = { response, passkeyName: " Key " };
  expect(v.parse(dispatch, input)).toEqual(input);
  expect(v.parse(passkeyAddBodySchema<PasskeyResponse>(), input)).toEqual({
    response,
    passkeyName: "Key",
  });
  const unlock = passkeyUnlockBodySchema<PasskeyResponse>();
  expect(v.parse(unlock, { response, bundle, baseVersion: 1 })).toEqual({
    response,
    bundle,
    baseVersion: 1,
  });
  expect(v.safeParse(unlock, { response, bundle, baseVersion: 0 }).success).toBe(false);
  expect(v.safeParse(dispatch, []).success).toBe(false);
});

it("keeps grant limits and optional/default device fields", () => {
  const keyUpdate = { bundle, baseVersion: 1, grants: [grant] };
  expect(v.parse(keysUpdateSchema, keyUpdate)).toEqual(keyUpdate);
  expect(
    v.safeParse(keysUpdateSchema, {
      ...keyUpdate,
      grants: Array.from({ length: 64 }, () => ({ ...grant })),
    }).success,
  ).toBe(true);
  expect(
    v.safeParse(keysUpdateSchema, {
      ...keyUpdate,
      grants: Array.from({ length: 65 }, () => ({ ...grant })),
    }).success,
  ).toBe(false);
  expect(
    v.safeParse(keysUpdateSchema, { ...keyUpdate, recoveryPublicKey: fingerprint }).success,
  ).toBe(false);
  const approval = { targetKeyFingerprint: fingerprint, grant };
  expect(v.parse(approveBodySchema, approval)).toEqual({ ...approval, renewApproval: false });
  expect(v.safeParse(approveBodySchema, { ...approval, renewApproval: null }).success).toBe(false);
  const recovery = { deviceProof, recoverySignature: deviceProof.signature };
  expect(v.parse(recoverVerifySchema, recovery)).toEqual({
    ...recovery,
    revokeOtherDevices: false,
  });
  expect(
    v.parse(recoverVerifySchema, { ...recovery, revokeOtherDevices: true }).revokeOtherDevices,
  ).toBe(true);
  expect(v.safeParse(recoverVerifySchema, { ...recovery, grant: null }).success).toBe(false);
  const registerRecovery = { ...recovery, recoveryPublicKey: fingerprint };
  expect(v.parse(registerRecoveryVerifySchema, registerRecovery)).toEqual(registerRecovery);
  expect(
    v.safeParse(registerRecoveryVerifySchema, { ...registerRecovery, recoveryPublicKey: "" })
      .success,
  ).toBe(false);
  expect(v.parse(claimGrantSchema, { deviceProof })).toEqual({ deviceProof });
  expect(v.safeParse(claimGrantSchema, {}).success).toBe(false);
  expect(v.parse(selfGrantSchema, { grant })).toEqual({ grant });
  expect(v.safeParse(selfGrantSchema, { grant: null }).success).toBe(false);
});

it("preserves stricter workspace requests and invitation defaults", () => {
  const workspace = { id, ownerId: id, access, metadata: manifest };
  expect(v.parse(workspaceCreateSchema, { ...workspace, role: "viewer" })).toEqual(workspace);
  expect(v.safeParse(workspaceCreateSchema, { ...workspace, access: undefined }).success).toBe(
    false,
  );
  const update = { metadata: manifest, keyVersion: 2 };
  expect(v.parse(workspaceUpdateSchema, update)).toEqual(update);
  expect(v.safeParse(workspaceUpdateSchema, { ...update, metadata: null }).success).toBe(false);
  expect(v.safeParse(workspaceUpdateSchema, { metadata: manifest }).success).toBe(false);
  const stop = { access, metadata: manifest, baseVersion: 100 };
  expect(v.parse(workspaceStopSharingSchema, stop)).toEqual(stop);
  expect(v.safeParse(workspaceStopSharingSchema, { ...stop, baseVersion: 101 }).success).toBe(
    false,
  );
  expect(v.parse(workspaceMemberUpdateSchema, { role: "viewer" })).toEqual({ role: "viewer" });
  expect(v.safeParse(workspaceMemberUpdateSchema, { role: "owner" }).success).toBe(false);
  expect(v.parse(invitationTokenSchema, invitation)).toEqual(invitation);
  expect(v.safeParse(invitationTokenSchema, { ...invitation, token: "" }).success).toBe(false);
  const join = {
    ...invitation,
    membershipId: id,
    access: { ...access, membershipId: id },
    keyVersion: 2,
  };
  expect(v.parse(workspaceJoinSchema, join)).toEqual(join);
  expect(
    v.safeParse(workspaceJoinSchema, { ...invitation, membershipId: id, access }).success,
  ).toBe(false);
  expect(v.safeParse(workspaceJoinSchema, { ...invitation, access, keyVersion: 2 }).success).toBe(
    false,
  );
  const create = { ...invitation, encryptedKey: manifest };
  expect(v.parse(workspaceInvitationCreateSchema, create)).toEqual({
    ...create,
    keyVersion: 1,
    role: "editor",
  });
  expect(v.safeParse(workspaceInvitationCreateSchema, { ...create, role: null }).success).toBe(
    false,
  );
});

it("preserves Turnstile limits and sync query scopes", () => {
  expect(v.parse(turnstileVerifySchema, { token: "x" })).toEqual({ token: "x" });
  expect(v.safeParse(turnstileVerifySchema, { token: "" }).success).toBe(false);
  expect(v.safeParse(turnstileVerifySchema, { token: "x".repeat(2049) }).success).toBe(false);
  expect(v.parse(syncStreamSchema, undefined)).toBeUndefined();
  expect(v.parse(syncStreamSchema, "navigation")).toBe("navigation");
  expect(v.parse(syncStreamSchema, id)).toBe(id);
  expect(v.safeParse(syncStreamSchema, "invalid").success).toBe(false);
  expect(v.parse(syncWorkspaceSchema, undefined)).toBeUndefined();
  expect(v.parse(syncWorkspaceSchema, id)).toBe(id);
  expect(v.safeParse(syncWorkspaceSchema, null).success).toBe(false);
});
