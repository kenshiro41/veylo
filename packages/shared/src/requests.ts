import { checkedObject } from "./validation";
import * as vb from "valibot";
import {
  deviceKeyGrantSchema,
  deviceProofSchema,
  fingerprintSchema,
  recoveryPublicKeySchema,
  signatureSchema,
} from "./device-auth";
import {
  type KeyBundle,
  keyBundleSchema,
  type PasskeyResponse,
  workspaceAccessSchema,
  workspaceRoleSchema,
  workspaceSchema,
} from "./index";
import { envelopeSchema, idSchema } from "./primitives";

// WebAuthn's ceremony-specific verification remains on the server. This guard
// preserves the existing opaque JSON object check without importing its SDK.
const passkeyResponseSchema = <T>() =>
  vb.custom<T>((v) => !!v && typeof v === "object" && !Array.isArray(v));
const passkeyNameSchema = vb.pipe(vb.string(), vb.trim(), vb.maxLength(100));

export const turnstileVerifySchema = checkedObject({ token: vb.pipe(vb.string(), vb.minLength(1), vb.maxLength(2048)) });
export type TurnstileVerifyBody = vb.InferInput<typeof turnstileVerifySchema>;

export const loginOptionsBodySchema = checkedObject({
  expectedUserId: vb.optional(idSchema),
  knownDeviceId: vb.optional(vb.nullable(idSchema)),
});
export type LoginOptionsBody = vb.InferInput<typeof loginOptionsBodySchema>;

export const authVerifyBodySchema = <T>() =>
  checkedObject({ response: passkeyResponseSchema<T>(), deviceProof: deviceProofSchema });
export type AuthVerifyBody = vb.InferInput<ReturnType<typeof authVerifyBodySchema<PasskeyResponse>>>;

export const registerOptionsSchema = checkedObject({ bundleId: idSchema });
export type RegisterOptionsBody = vb.InferInput<typeof registerOptionsSchema>;

export type SyncedKeyBundle = KeyBundle & {
  kdf: null;
  passkeyAccess: NonNullable<KeyBundle["passkeyAccess"]>;
};
const syncedKeyBundleSchema = vb.pipe(
  keyBundleSchema,
  vb.check((bundle) => bundle.kdf === null && Boolean(bundle.passkeyAccess)),
  vb.transform((bundle) => bundle as SyncedKeyBundle),
);

export const registerVerifySchema = <T>() =>
  checkedObject({
    response: passkeyResponseSchema<T>(),
    bundle: syncedKeyBundleSchema,
    deviceProof: deviceProofSchema,
    recoveryPublicKey: recoveryPublicKeySchema,
    passkeyName: vb.optional(passkeyNameSchema),
    deviceGrant: deviceKeyGrantSchema,
  });
// Existing callers send a normalized KeyBundle. The server additionally
// enforces the registration-only synchronized bundle refinement.
export type RegisterVerifyBody = Omit<
  vb.InferInput<ReturnType<typeof registerVerifySchema<PasskeyResponse>>>,
  "bundle"
> & { bundle: KeyBundle };

export const passkeyAddBodySchema = <T>() =>
  checkedObject({
    response: passkeyResponseSchema<T>(),
    passkeyName: vb.optional(passkeyNameSchema),
  });
export type PasskeyAddBody =
  | PasskeyResponse
  | vb.InferInput<ReturnType<typeof passkeyAddBodySchema<PasskeyResponse>>>;

export const passkeyUnlockBodySchema = <T>() =>
  checkedObject({
    response: passkeyResponseSchema<T>(),
    bundle: keyBundleSchema,
    baseVersion: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
    passkeyName: vb.optional(passkeyNameSchema),
  });
export type PasskeyUnlockBody = vb.InferOutput<ReturnType<typeof passkeyUnlockBodySchema<PasskeyResponse>>>;

// Preserve the server's legacy/raw versus wrapped dispatch before applying
// the branch-specific schema, including malformed bundle/baseVersion values.
export const passkeyVerifyBodySchema = <T>() =>
  passkeyResponseSchema<
    T | (vb.InferInput<ReturnType<typeof passkeyAddBodySchema<T>>> & {
      bundle?: unknown;
      baseVersion?: unknown;
    })
  >();

export const keysUpdateSchema = checkedObject({
  bundle: keyBundleSchema,
  baseVersion: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
  recoveryPublicKey: vb.optional(recoveryPublicKeySchema),
  nextAccessKeyVersion: vb.optional(vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1))),
  grants: vb.optional(vb.pipe(vb.array(deviceKeyGrantSchema), vb.maxLength(64))),
});
export type KeysUpdateBody = vb.InferOutput<typeof keysUpdateSchema>;

export const approveBodySchema = checkedObject({
  targetKeyFingerprint: fingerprintSchema,
  expectedAccessKeyVersion: vb.optional(vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1))),
  renewApproval: vb.optional(vb.boolean(), false),
  grant: deviceKeyGrantSchema,
});
export type ApproveBody = vb.InferInput<typeof approveBodySchema>;

export const recoverVerifySchema = checkedObject({
  deviceProof: deviceProofSchema,
  recoverySignature: signatureSchema,
  revokeOtherDevices: vb.optional(vb.boolean(), false),
  grant: vb.optional(deviceKeyGrantSchema),
});
export type RecoverVerifyBody = vb.InferInput<typeof recoverVerifySchema>;

export const registerRecoveryVerifySchema = checkedObject({
  recoveryPublicKey: recoveryPublicKeySchema,
  deviceProof: deviceProofSchema,
  recoverySignature: signatureSchema,
});
export type RegisterRecoveryVerifyBody = vb.InferInput<typeof registerRecoveryVerifySchema>;

export const claimGrantSchema = checkedObject({ deviceProof: deviceProofSchema });
export type ClaimGrantBody = vb.InferInput<typeof claimGrantSchema>;

export const selfGrantSchema = checkedObject({ grant: deviceKeyGrantSchema });
export type SelfGrantBody = vb.InferInput<typeof selfGrantSchema>;

export const workspaceCreateSchema = checkedObject({ ...vb.pick(workspaceSchema.pipe[1], ["id", "ownerId"]).entries, access: workspaceAccessSchema, metadata: envelopeSchema });

export const workspaceUpdateSchema = checkedObject({ metadata: envelopeSchema });
// The original client permits nullable metadata from cached Workspace values;
// keep that public type while the server continues rejecting null.
export type WorkspaceUpdateBody = {
  metadata: vb.InferInput<typeof workspaceUpdateSchema>["metadata"] | null;
};

export const workspaceStopSharingSchema = checkedObject({
  access: workspaceAccessSchema,
  metadata: envelopeSchema,
  baseVersion: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1), vb.maxValue(100)),
});
export type WorkspaceStopSharingBody = vb.InferInput<typeof workspaceStopSharingSchema>;

export const workspaceMemberUpdateSchema = checkedObject({ role: workspaceRoleSchema });
export type WorkspaceMemberUpdateBody = vb.InferInput<typeof workspaceMemberUpdateSchema>;

export const invitationTokenSchema = checkedObject({
  id: idSchema,
  token: vb.pipe(vb.string(), vb.regex(/^[A-Za-z0-9_-]{43}$/)),
});
export type InvitationTokenBody = vb.InferInput<typeof invitationTokenSchema>;

export const workspaceInvitationCreateSchema = checkedObject({ ...invitationTokenSchema.pipe[1].entries, encryptedKey: envelopeSchema,
  keyVersion: vb.optional(vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)), 1),
  role: vb.optional(workspaceRoleSchema, "editor"), });
// Keep the client's explicit keyVersion/role while accepting legacy omissions
// at the server boundary.
export type WorkspaceInvitationCreateBody = vb.InferOutput<typeof workspaceInvitationCreateSchema>;

export const workspaceJoinSchema = checkedObject({ ...invitationTokenSchema.pipe[1].entries, access: workspaceAccessSchema });
export type WorkspaceJoinBody = vb.InferInput<typeof workspaceJoinSchema>;

export const syncCursorSchema = vb.pipe(vb.unknown(), vb.transform((input) => { try { return Number(input); } catch { return NaN; } }), vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0));
export const syncStreamSchema = vb.optional(vb.union([vb.literal("navigation"), idSchema]));
export const syncWorkspaceSchema = vb.optional(idSchema);
export type SyncCursor = vb.InferOutput<typeof syncCursorSchema>;
export type SyncWorkspace = vb.InferOutput<typeof syncWorkspaceSchema>;
export type SyncStreamBody = {
  cursor: SyncCursor;
  stream: NonNullable<vb.InferOutput<typeof syncStreamSchema>>;
  workspaceId?: SyncWorkspace;
};
