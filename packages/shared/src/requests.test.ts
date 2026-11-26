import { expect, it } from "vite-plus/test";
import legacyJson from "../../../tests/fixtures/legacy-backup.json";
import { backupSchema, type PasskeyResponse } from "./index";
import {
  approveBodySchema,
  authVerifyBodySchema,
  claimGrantSchema,
  invitationTokenSchema,
  keysUpdateSchema,
  loginOptionsBodySchema,
  passkeyAddBodySchema,
  passkeyUnlockBodySchema,
  passkeyVerifyBodySchema,
  recoverVerifySchema,
  registerOptionsSchema,
  registerRecoveryVerifySchema,
  registerVerifySchema,
  selfGrantSchema,
  syncCursorSchema,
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

const { bundle, manifest } = backupSchema.parse(legacyJson);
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
  expect(loginOptionsBodySchema.parse({ extra: true })).toEqual({});
  expect(loginOptionsBodySchema.parse({ expectedUserId: id, knownDeviceId: null })).toEqual({
    expectedUserId: id,
    knownDeviceId: null,
  });
  expect(loginOptionsBodySchema.parse({ knownDeviceId: id })).toEqual({ knownDeviceId: id });
  expect(loginOptionsBodySchema.safeParse({ expectedUserId: null }).success).toBe(false);
  expect(loginOptionsBodySchema.safeParse({ knownDeviceId: "invalid" }).success).toBe(false);
  expect(registerOptionsSchema.parse({ bundleId: id })).toEqual({ bundleId: id });
  expect(registerOptionsSchema.safeParse({ bundleId: null }).success).toBe(false);
});

it("keeps WebAuthn JSON opaque until ceremony verification", () => {
  const schema = authVerifyBodySchema<PasskeyResponse>();
  expect(schema.parse({ response, deviceProof })).toEqual({ response, deviceProof });
  expect(schema.safeParse({ response: {}, deviceProof }).success).toBe(true);
  for (const invalid of [null, [], "response", 0])
    expect(schema.safeParse({ response: invalid, deviceProof }).success).toBe(false);
  expect(schema.safeParse({ response, deviceProof: {} }).success).toBe(false);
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
  expect(schema.parse(input)).toEqual({ ...input, passkeyName: "Browser" });
  expect(schema.safeParse({ ...input, bundle }).success).toBe(false);
  expect(schema.safeParse({ ...input, passkeyName: null }).success).toBe(false);
  expect(schema.safeParse({ ...input, passkeyName: "x".repeat(101) }).success).toBe(false);
});

it("preserves raw and wrapped passkey requests and validates unlock inputs", () => {
  const dispatch = passkeyVerifyBodySchema<PasskeyResponse>();
  expect(dispatch.parse(response)).toEqual(response);
  const input = { response, passkeyName: " Key " };
  expect(dispatch.parse(input)).toEqual(input);
  expect(passkeyAddBodySchema<PasskeyResponse>().parse(input)).toEqual({
    response,
    passkeyName: "Key",
  });
  const unlock = passkeyUnlockBodySchema<PasskeyResponse>();
  expect(unlock.parse({ response, bundle, baseVersion: 1 })).toEqual({
    response,
    bundle,
    baseVersion: 1,
  });
  expect(unlock.safeParse({ response, bundle, baseVersion: 0 }).success).toBe(false);
  expect(dispatch.safeParse([]).success).toBe(false);
});

it("keeps grant limits and optional/default device fields", () => {
  const keyUpdate = { bundle, baseVersion: 1, grants: [grant] };
  expect(keysUpdateSchema.parse(keyUpdate)).toEqual(keyUpdate);
  expect(
    keysUpdateSchema.safeParse({ ...keyUpdate, grants: Array<typeof grant>(65).fill(grant) }).success,
  ).toBe(false);
  const approval = { targetKeyFingerprint: fingerprint, grant };
  expect(approveBodySchema.parse(approval)).toEqual({ ...approval, renewApproval: false });
  expect(approveBodySchema.safeParse({ ...approval, renewApproval: null }).success).toBe(false);
  const recovery = { deviceProof, recoverySignature: deviceProof.signature };
  expect(recoverVerifySchema.parse(recovery)).toEqual({ ...recovery, revokeOtherDevices: false });
  expect(
    recoverVerifySchema.parse({ ...recovery, revokeOtherDevices: true }).revokeOtherDevices,
  ).toBe(true);
  expect(recoverVerifySchema.safeParse({ ...recovery, grant: null }).success).toBe(false);
  const registerRecovery = { ...recovery, recoveryPublicKey: fingerprint };
  expect(registerRecoveryVerifySchema.parse(registerRecovery)).toEqual(registerRecovery);
  expect(
    registerRecoveryVerifySchema.safeParse({ ...registerRecovery, recoveryPublicKey: "" }).success,
  ).toBe(false);
  expect(claimGrantSchema.parse({ deviceProof })).toEqual({ deviceProof });
  expect(claimGrantSchema.safeParse({}).success).toBe(false);
  expect(selfGrantSchema.parse({ grant })).toEqual({ grant });
  expect(selfGrantSchema.safeParse({ grant: null }).success).toBe(false);
});

it("preserves stricter workspace requests and invitation defaults", () => {
  const workspace = { id, ownerId: id, access, metadata: manifest };
  expect(workspaceCreateSchema.parse({ ...workspace, role: "viewer" })).toEqual(workspace);
  expect(workspaceCreateSchema.safeParse({ ...workspace, access: undefined }).success).toBe(false);
  expect(workspaceUpdateSchema.parse({ metadata: manifest })).toEqual({ metadata: manifest });
  expect(workspaceUpdateSchema.safeParse({ metadata: null }).success).toBe(false);
  const stop = { access, metadata: manifest, baseVersion: 100 };
  expect(workspaceStopSharingSchema.parse(stop)).toEqual(stop);
  expect(workspaceStopSharingSchema.safeParse({ ...stop, baseVersion: 101 }).success).toBe(false);
  expect(workspaceMemberUpdateSchema.parse({ role: "viewer" })).toEqual({ role: "viewer" });
  expect(workspaceMemberUpdateSchema.safeParse({ role: "owner" }).success).toBe(false);
  expect(invitationTokenSchema.parse(invitation)).toEqual(invitation);
  expect(invitationTokenSchema.safeParse({ ...invitation, token: "" }).success).toBe(false);
  expect(workspaceJoinSchema.parse({ ...invitation, access })).toEqual({ ...invitation, access });
  const create = { ...invitation, encryptedKey: manifest };
  expect(workspaceInvitationCreateSchema.parse(create)).toEqual({
    ...create,
    keyVersion: 1,
    role: "editor",
  });
  expect(workspaceInvitationCreateSchema.safeParse({ ...create, role: null }).success).toBe(false);
});

it("preserves Turnstile limits and sync query coercion", () => {
  expect(turnstileVerifySchema.parse({ token: "x" })).toEqual({ token: "x" });
  expect(turnstileVerifySchema.safeParse({ token: "" }).success).toBe(false);
  expect(turnstileVerifySchema.safeParse({ token: "x".repeat(2049) }).success).toBe(false);
  expect(syncCursorSchema.parse("0")).toBe(0);
  expect(syncCursorSchema.parse("12")).toBe(12);
  expect(syncCursorSchema.safeParse("-1").success).toBe(false);
  expect(syncCursorSchema.safeParse("1.5").success).toBe(false);
  expect(syncStreamSchema.parse(undefined)).toBeUndefined();
  expect(syncStreamSchema.parse("navigation")).toBe("navigation");
  expect(syncStreamSchema.parse(id)).toBe(id);
  expect(syncStreamSchema.safeParse("invalid").success).toBe(false);
  expect(syncWorkspaceSchema.parse(undefined)).toBeUndefined();
  expect(syncWorkspaceSchema.parse(id)).toBe(id);
  expect(syncWorkspaceSchema.safeParse(null).success).toBe(false);
});
