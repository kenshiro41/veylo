import { z } from "zod";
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
  z.custom<T>((v) => !!v && typeof v === "object" && !Array.isArray(v));
const passkeyNameSchema = z.string().trim().max(100);

export const turnstileVerifySchema = z.object({ token: z.string().min(1).max(2048) });
export type TurnstileVerifyBody = z.input<typeof turnstileVerifySchema>;

export const loginOptionsBodySchema = z.object({
  expectedUserId: idSchema.optional(),
  knownDeviceId: idSchema.nullable().optional(),
});
export type LoginOptionsBody = z.input<typeof loginOptionsBodySchema>;

export const authVerifyBodySchema = <T>() =>
  z.object({ response: passkeyResponseSchema<T>(), deviceProof: deviceProofSchema });
export type AuthVerifyBody = z.input<ReturnType<typeof authVerifyBodySchema<PasskeyResponse>>>;

export const registerOptionsSchema = z.object({ bundleId: idSchema });
export type RegisterOptionsBody = z.input<typeof registerOptionsSchema>;

const syncedKeyBundleSchema = keyBundleSchema.refine(
  (
    bundle,
  ): bundle is KeyBundle & {
    kdf: null;
    passkeyAccess: NonNullable<KeyBundle["passkeyAccess"]>;
  } => bundle.kdf === null && Boolean(bundle.passkeyAccess),
);

export type SyncedKeyBundle = z.output<typeof syncedKeyBundleSchema>;

export const registerVerifySchema = <T>() =>
  z.object({
    response: passkeyResponseSchema<T>(),
    bundle: syncedKeyBundleSchema,
    deviceProof: deviceProofSchema,
    recoveryPublicKey: recoveryPublicKeySchema,
    passkeyName: passkeyNameSchema.optional(),
    deviceGrant: deviceKeyGrantSchema,
  });
// Existing callers send a normalized KeyBundle. The server additionally
// enforces the registration-only synchronized bundle refinement.
export type RegisterVerifyBody = Omit<
  z.input<ReturnType<typeof registerVerifySchema<PasskeyResponse>>>,
  "bundle"
> & { bundle: KeyBundle };

export const passkeyAddBodySchema = <T>() =>
  z.object({
    response: passkeyResponseSchema<T>(),
    passkeyName: passkeyNameSchema.optional(),
  });
export type PasskeyAddBody =
  | PasskeyResponse
  | z.input<ReturnType<typeof passkeyAddBodySchema<PasskeyResponse>>>;

export const passkeyUnlockBodySchema = <T>() =>
  z.object({
    response: passkeyResponseSchema<T>(),
    bundle: keyBundleSchema,
    baseVersion: z.number().int().positive(),
    passkeyName: passkeyNameSchema.optional(),
  });
export type PasskeyUnlockBody = z.output<ReturnType<typeof passkeyUnlockBodySchema<PasskeyResponse>>>;

// Preserve the server's legacy/raw versus wrapped dispatch before applying
// the branch-specific schema, including malformed bundle/baseVersion values.
export const passkeyVerifyBodySchema = <T>() =>
  passkeyResponseSchema<
    T | (z.input<ReturnType<typeof passkeyAddBodySchema<T>>> & {
      bundle?: unknown;
      baseVersion?: unknown;
    })
  >();

export const keysUpdateSchema = z.object({
  bundle: keyBundleSchema,
  baseVersion: z.number().int().positive(),
  recoveryPublicKey: recoveryPublicKeySchema.optional(),
  nextAccessKeyVersion: z.number().int().positive().optional(),
  grants: z.array(deviceKeyGrantSchema).max(64).optional(),
});
export type KeysUpdateBody = z.output<typeof keysUpdateSchema>;

export const approveBodySchema = z.object({
  targetKeyFingerprint: fingerprintSchema,
  expectedAccessKeyVersion: z.number().int().positive().optional(),
  renewApproval: z.boolean().default(false),
  grant: deviceKeyGrantSchema,
});
export type ApproveBody = z.input<typeof approveBodySchema>;

export const recoverVerifySchema = z.object({
  deviceProof: deviceProofSchema,
  recoverySignature: signatureSchema,
  revokeOtherDevices: z.boolean().default(false),
  grant: deviceKeyGrantSchema.optional(),
});
export type RecoverVerifyBody = z.input<typeof recoverVerifySchema>;

export const registerRecoveryVerifySchema = z.object({
  recoveryPublicKey: recoveryPublicKeySchema,
  deviceProof: deviceProofSchema,
  recoverySignature: signatureSchema,
});
export type RegisterRecoveryVerifyBody = z.input<typeof registerRecoveryVerifySchema>;

export const claimGrantSchema = z.object({ deviceProof: deviceProofSchema });
export type ClaimGrantBody = z.input<typeof claimGrantSchema>;

export const selfGrantSchema = z.object({ grant: deviceKeyGrantSchema });
export type SelfGrantBody = z.input<typeof selfGrantSchema>;

export const workspaceCreateSchema = workspaceSchema
  .pick({ id: true, ownerId: true })
  .extend({ access: workspaceAccessSchema, metadata: envelopeSchema });

export const workspaceUpdateSchema = z.object({ metadata: envelopeSchema });
// The original client permits nullable metadata from cached Workspace values;
// keep that public type while the server continues rejecting null.
export type WorkspaceUpdateBody = {
  metadata: z.input<typeof workspaceUpdateSchema>["metadata"] | null;
};

export const workspaceStopSharingSchema = z.object({
  access: workspaceAccessSchema,
  metadata: envelopeSchema,
  baseVersion: z.number().int().min(1).max(100),
});
export type WorkspaceStopSharingBody = z.input<typeof workspaceStopSharingSchema>;

export const workspaceMemberUpdateSchema = z.object({ role: workspaceRoleSchema });
export type WorkspaceMemberUpdateBody = z.input<typeof workspaceMemberUpdateSchema>;

export const invitationTokenSchema = z.object({
  id: idSchema,
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type InvitationTokenBody = z.input<typeof invitationTokenSchema>;

export const workspaceInvitationCreateSchema = invitationTokenSchema.extend({
  encryptedKey: envelopeSchema,
  keyVersion: z.number().int().positive().default(1),
  role: workspaceRoleSchema.default("editor"),
});
// Keep the client's explicit keyVersion/role while accepting legacy omissions
// at the server boundary.
export type WorkspaceInvitationCreateBody = z.output<typeof workspaceInvitationCreateSchema>;

export const workspaceJoinSchema = invitationTokenSchema.extend({ access: workspaceAccessSchema });
export type WorkspaceJoinBody = z.input<typeof workspaceJoinSchema>;

export const syncCursorSchema = z.coerce.number().int().nonnegative();
export const syncStreamSchema = z.union([z.literal("navigation"), idSchema]).optional();
export const syncWorkspaceSchema = idSchema.optional();
export type SyncCursor = z.output<typeof syncCursorSchema>;
export type SyncWorkspace = z.output<typeof syncWorkspaceSchema>;
export type SyncStreamBody = {
  cursor: SyncCursor;
  stream: NonNullable<z.output<typeof syncStreamSchema>>;
  workspaceId?: SyncWorkspace;
};
