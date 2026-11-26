import * as vb from "valibot";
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

const { bundle, manifest } = vb.parse(backupSchema, legacyJson);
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
  expect(vb.parse(loginOptionsBodySchema, { extra: true })).toEqual({});
  expect(vb.parse(loginOptionsBodySchema, { expectedUserId: id, knownDeviceId: null })).toEqual({
    expectedUserId: id,
    knownDeviceId: null,
  });
  expect(vb.parse(loginOptionsBodySchema, { knownDeviceId: id })).toEqual({ knownDeviceId: id });
  expect(vb.safeParse(loginOptionsBodySchema, { expectedUserId: null }).success).toBe(false);
  expect(vb.safeParse(loginOptionsBodySchema, { knownDeviceId: "invalid" }).success).toBe(false);
  expect(vb.parse(registerOptionsSchema, { bundleId: id })).toEqual({ bundleId: id });
  expect(vb.safeParse(registerOptionsSchema, { bundleId: null }).success).toBe(false);
});

it("keeps WebAuthn JSON opaque until ceremony verification", () => {
  const schema = authVerifyBodySchema<PasskeyResponse>();
  expect(vb.parse(schema, { response, deviceProof })).toEqual({ response, deviceProof });
  expect(vb.safeParse(schema, { response: {}, deviceProof }).success).toBe(true);
  for (const invalid of [null, [], "response", 0])
    expect(vb.safeParse(schema, { response: invalid, deviceProof }).success).toBe(false);
  expect(vb.safeParse(schema, { response, deviceProof: {} }).success).toBe(false);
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
  expect(vb.parse(schema, input)).toEqual({ ...input, passkeyName: "Browser" });
  expect(vb.safeParse(schema, { ...input, bundle }).success).toBe(false);
  expect(vb.safeParse(schema, { ...input, passkeyName: null }).success).toBe(false);
  expect(vb.safeParse(schema, { ...input, passkeyName: "x".repeat(101) }).success).toBe(false);
});

it("preserves raw and wrapped passkey requests and validates unlock inputs", () => {
  const dispatch = passkeyVerifyBodySchema<PasskeyResponse>();
  expect(vb.parse(dispatch, response)).toEqual(response);
  const input = { response, passkeyName: " Key " };
  expect(vb.parse(dispatch, input)).toEqual(input);
  expect(vb.parse(passkeyAddBodySchema<PasskeyResponse>(), input)).toEqual({
    response,
    passkeyName: "Key",
  });
  const unlock = passkeyUnlockBodySchema<PasskeyResponse>();
  expect(vb.parse(unlock, { response, bundle, baseVersion: 1 })).toEqual({
    response,
    bundle,
    baseVersion: 1,
  });
  expect(vb.safeParse(unlock, { response, bundle, baseVersion: 0 }).success).toBe(false);
  expect(vb.safeParse(dispatch, []).success).toBe(false);
});

it("keeps grant limits and optional/default device fields", () => {
  const keyUpdate = { bundle, baseVersion: 1, grants: [grant] };
  expect(vb.parse(keysUpdateSchema, keyUpdate)).toEqual(keyUpdate);
  expect(
    vb.safeParse(keysUpdateSchema, { ...keyUpdate, grants: Array<typeof grant>(65).fill(grant) }).success,
  ).toBe(false);
  const approval = { targetKeyFingerprint: fingerprint, grant };
  expect(vb.parse(approveBodySchema, approval)).toEqual({ ...approval, renewApproval: false });
  expect(vb.safeParse(approveBodySchema, { ...approval, renewApproval: null }).success).toBe(false);
  const recovery = { deviceProof, recoverySignature: deviceProof.signature };
  expect(vb.parse(recoverVerifySchema, recovery)).toEqual({ ...recovery, revokeOtherDevices: false });
  expect(
    vb.parse(recoverVerifySchema, { ...recovery, revokeOtherDevices: true }).revokeOtherDevices,
  ).toBe(true);
  expect(vb.safeParse(recoverVerifySchema, { ...recovery, grant: null }).success).toBe(false);
  const registerRecovery = { ...recovery, recoveryPublicKey: fingerprint };
  expect(vb.parse(registerRecoveryVerifySchema, registerRecovery)).toEqual(registerRecovery);
  expect(
    vb.safeParse(registerRecoveryVerifySchema, { ...registerRecovery, recoveryPublicKey: "" }).success,
  ).toBe(false);
  expect(vb.parse(claimGrantSchema, { deviceProof })).toEqual({ deviceProof });
  expect(vb.safeParse(claimGrantSchema, {}).success).toBe(false);
  expect(vb.parse(selfGrantSchema, { grant })).toEqual({ grant });
  expect(vb.safeParse(selfGrantSchema, { grant: null }).success).toBe(false);
});

it("preserves stricter workspace requests and invitation defaults", () => {
  const workspace = { id, ownerId: id, access, metadata: manifest };
  expect(vb.parse(workspaceCreateSchema, { ...workspace, role: "viewer" })).toEqual(workspace);
  expect(vb.safeParse(workspaceCreateSchema, { ...workspace, access: undefined }).success).toBe(false);
  expect(vb.parse(workspaceUpdateSchema, { metadata: manifest })).toEqual({ metadata: manifest });
  expect(vb.safeParse(workspaceUpdateSchema, { metadata: null }).success).toBe(false);
  const stop = { access, metadata: manifest, baseVersion: 100 };
  expect(vb.parse(workspaceStopSharingSchema, stop)).toEqual(stop);
  expect(vb.safeParse(workspaceStopSharingSchema, { ...stop, baseVersion: 101 }).success).toBe(false);
  expect(vb.parse(workspaceMemberUpdateSchema, { role: "viewer" })).toEqual({ role: "viewer" });
  expect(vb.safeParse(workspaceMemberUpdateSchema, { role: "owner" }).success).toBe(false);
  expect(vb.parse(invitationTokenSchema, invitation)).toEqual(invitation);
  expect(vb.safeParse(invitationTokenSchema, { ...invitation, token: "" }).success).toBe(false);
  expect(vb.parse(workspaceJoinSchema, { ...invitation, access })).toEqual({ ...invitation, access });
  const create = { ...invitation, encryptedKey: manifest };
  expect(vb.parse(workspaceInvitationCreateSchema, create)).toEqual({
    ...create,
    keyVersion: 1,
    role: "editor",
  });
  expect(vb.safeParse(workspaceInvitationCreateSchema, { ...create, role: null }).success).toBe(false);
});

it("preserves Turnstile limits and sync query coercion", () => {
  expect(vb.parse(turnstileVerifySchema, { token: "x" })).toEqual({ token: "x" });
  expect(vb.safeParse(turnstileVerifySchema, { token: "" }).success).toBe(false);
  expect(vb.safeParse(turnstileVerifySchema, { token: "x".repeat(2049) }).success).toBe(false);
  expect(vb.parse(syncCursorSchema, "0")).toBe(0);
  expect(vb.parse(syncCursorSchema, "12")).toBe(12);
  expect(vb.safeParse(syncCursorSchema, "-1").success).toBe(false);
  expect(vb.safeParse(syncCursorSchema, "1.5").success).toBe(false);
  expect(vb.parse(syncStreamSchema, undefined)).toBeUndefined();
  expect(vb.parse(syncStreamSchema, "navigation")).toBe("navigation");
  expect(vb.parse(syncStreamSchema, id)).toBe(id);
  expect(vb.safeParse(syncStreamSchema, "invalid").success).toBe(false);
  expect(vb.parse(syncWorkspaceSchema, undefined)).toBeUndefined();
  expect(vb.parse(syncWorkspaceSchema, id)).toBe(id);
  expect(vb.safeParse(syncWorkspaceSchema, null).success).toBe(false);
});
