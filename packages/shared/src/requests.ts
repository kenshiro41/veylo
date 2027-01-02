import * as v from "valibot";
import { oobApprovalCommitSchema } from "./device-approval";
import {
  deviceKeyGrantSchema,
  PQ_REVIEW,
  legacySignature,
  migrationProofSchema,
  migrationPeerSchema,
  migrationWorkspaceSchema,
  deviceProofSchema,
  fingerprintSchema,
  recoveryPublicKeySchema,
  signatureSchema,
} from "./device-auth";
import {
  type KeyBundle,
  ownerRecoverySchema,
  keyBundleSchema,
  type PasskeyResponse,
  workspaceAccessSchema,
  workspaceRoleSchema,
  workspaceSchema,
} from "./index";
import { keyHistoryDigestSchema, keyHistorySegmentSchema, MAX_LEGACY_KEYS } from "./key-history";
import {
  accountAvatarRefEnvelopeSchema,
  accountDisplayNameEnvelopeSchema,
  accountDisplayNameSchema,
  avatarContentEnvelopeSchema,
  envelopeSchema,
  idSchema,
  workspaceProfileEnvelopeSchema,
  wrappedKeyEnvelopeSchema,
} from "./primitives";
import { checkedObject, checkedStrictObject } from "./validation";
import {
  MAX_WORKSPACE_ROTATION_DEVICES,
  workspaceCheckpointSchema,
  workspaceGrantPayloadSchema,
} from "./workspace-grants";

// WebAuthn's ceremony-specific verification remains on the server. This guard
// preserves the existing opaque JSON object check without importing its SDK.
const passkeyResponseSchema = <T>() =>
  v.custom<T>((value) => !!value && typeof value === "object" && !Array.isArray(value));
const passkeyNameSchema = v.pipe(v.string(), v.trim(), v.maxLength(100));

export const turnstileVerifySchema = checkedObject({
  token: v.pipe(v.string(), v.minLength(1), v.maxLength(2048)),
});
export type TurnstileVerifyBody = v.InferInput<typeof turnstileVerifySchema>;

export const loginOptionsBodySchema = checkedObject({
  expectedUserId: v.optional(idSchema),
  knownDeviceId: v.optional(v.nullable(idSchema)),
});
export type LoginOptionsBody = v.InferInput<typeof loginOptionsBodySchema>;

export const authVerifyBodySchema = <T>() =>
  checkedObject({
    response: passkeyResponseSchema<T>(),
    deviceProof: PQ_REVIEW
      ? v.union([
          checkedObject({
            ...migrationProofSchema.pipe[1].entries,
            stagedProof: v.optional(deviceProofSchema),
          }),
          checkedObject({
            ...deviceProofSchema.pipe[1].entries,
            stagedProof: v.optional(deviceProofSchema),
          }),
          deviceProofSchema,
        ])
      : deviceProofSchema,
  });
export type AuthVerifyBody = v.InferInput<ReturnType<typeof authVerifyBodySchema<PasskeyResponse>>>;

export const registerOptionsSchema = checkedObject({
  bundleId: idSchema,
  displayName: v.optional(accountDisplayNameSchema),
});
export type RegisterOptionsBody = v.InferInput<typeof registerOptionsSchema>;

export type SyncedKeyBundle = KeyBundle & {
  kdf: null;
  passkeyAccess: NonNullable<KeyBundle["passkeyAccess"]>;
};
const syncedKeyBundleSchema = v.pipe(
  keyBundleSchema,
  v.rawTransform(({ dataset, addIssue, NEVER }): SyncedKeyBundle => {
    const bundle = dataset.value;
    if (bundle.kdf !== null || !bundle.passkeyAccess) {
      addIssue({ message: "Invalid synchronized key bundle" });
      return NEVER;
    }
    return { ...bundle, kdf: bundle.kdf, passkeyAccess: bundle.passkeyAccess };
  }),
);

export const registerVerifySchema = <T>() =>
  checkedObject({
    response: passkeyResponseSchema<T>(),
    bundle: syncedKeyBundleSchema,
    deviceProof: deviceProofSchema,
    recoveryPublicKey: recoveryPublicKeySchema,
    passkeyName: v.optional(passkeyNameSchema),
    encryptedDisplayName: v.optional(accountDisplayNameEnvelopeSchema),
    deviceGrant: deviceKeyGrantSchema,
  });
// Existing callers send a normalized KeyBundle. The server additionally
// enforces the registration-only synchronized bundle refinement.
export type RegisterVerifyBody = Omit<
  v.InferInput<ReturnType<typeof registerVerifySchema<PasskeyResponse>>>,
  "bundle"
> & { bundle: KeyBundle };

export const passkeyOptionsBodySchema = checkedObject({
  displayName: v.optional(accountDisplayNameSchema),
  expectedUserId: idSchema,
  expectedEncryptedDisplayName: v.nullable(accountDisplayNameEnvelopeSchema),
});
export type PasskeyOptionsBody = v.InferInput<typeof passkeyOptionsBodySchema>;

export const accountDisplayNameUpdateSchema = checkedObject({
  keyVersion: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  expectedUserId: idSchema,
  encryptedDisplayName: accountDisplayNameEnvelopeSchema,
});
export type AccountDisplayNameUpdateBody = v.InferInput<typeof accountDisplayNameUpdateSchema>;

const avatarAttachmentSchema = checkedObject({
  id: idSchema,
  vaultId: idSchema,
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  wrappedKey: wrappedKeyEnvelopeSchema,
  content: avatarContentEnvelopeSchema,
});
export type AvatarAttachment = v.InferOutput<typeof avatarAttachmentSchema>;

export const accountAvatarUpdateSchema = checkedObject({
  expectedUserId: idSchema,
  encryptedAvatar: accountAvatarRefEnvelopeSchema,
  asset: avatarAttachmentSchema,
});
export type AccountAvatarUpdateBody = v.InferInput<typeof accountAvatarUpdateSchema>;

export const accountAvatarDeleteSchema = checkedObject({
  expectedUserId: idSchema,
});
export type AccountAvatarDeleteBody = v.InferInput<typeof accountAvatarDeleteSchema>;

export const workspaceProfileUpdateSchema = v.pipe(
  checkedObject({
    keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    baseRevision: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
    revision: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    ciphertext: workspaceProfileEnvelopeSchema,
    avatar: v.optional(v.nullable(avatarAttachmentSchema)),
  }),
  v.check((input) => input.revision === input.baseRevision + 1),
  v.check((input) => !input.avatar || input.avatar.keyVersion === input.keyVersion),
);
export type WorkspaceProfileUpdateBody = v.InferInput<typeof workspaceProfileUpdateSchema>;

export const passkeyAddBodySchema = <T>() =>
  checkedObject({
    response: passkeyResponseSchema<T>(),
    passkeyName: v.optional(passkeyNameSchema),
  });
export type PasskeyAddBody =
  | PasskeyResponse
  | v.InferInput<ReturnType<typeof passkeyAddBodySchema<PasskeyResponse>>>;

export const passkeyUnlockBodySchema = <T>() =>
  checkedObject({
    response: passkeyResponseSchema<T>(),
    bundle: keyBundleSchema,
    baseVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    passkeyName: v.optional(passkeyNameSchema),
  });
export type PasskeyUnlockBody = v.InferOutput<
  ReturnType<typeof passkeyUnlockBodySchema<PasskeyResponse>>
>;

// Preserve the server's legacy/raw versus wrapped dispatch before applying
// the branch-specific schema, including malformed bundle/baseVersion values.
export const passkeyVerifyBodySchema = <T>() =>
  passkeyResponseSchema<
    | T
    | (v.InferInput<ReturnType<typeof passkeyAddBodySchema<T>>> & {
        bundle?: unknown;
        baseVersion?: unknown;
      })
  >();

export const MAX_OWNER_RECOVERY_WRAPS = 256;
export const MAX_API_BODY_BYTES = 1_100_000;
export const MAX_KEY_UPDATE_GRANTS = 64;

export const compromiseStartSchema = checkedStrictObject({ expectedUserId: idSchema });
export const keysUpdateSchema = checkedStrictObject({
  recoveryChange: v.optional(
    checkedStrictObject({
      recoveryPublicKey: recoveryPublicKeySchema,
      workspaceRecovery: v.optional(
        v.pipe(
          v.array(ownerRecoverySchema),
          v.maxLength(MAX_OWNER_RECOVERY_WRAPS),
          v.check((rows) => new Set(rows.map((row) => row.workspaceId)).size === rows.length),
        ),
      ),
      previousSignature: PQ_REVIEW ? v.union([legacySignature, signatureSchema]) : signatureSchema,
      legacyDeviceSignature: v.optional(
        PQ_REVIEW ? v.union([legacySignature, signatureSchema]) : legacySignature,
      ),
      migrationDisplayName: v.optional(
        PQ_REVIEW
          ? checkedStrictObject({
              previous: accountDisplayNameEnvelopeSchema,
              next: accountDisplayNameEnvelopeSchema,
            })
          : v.never(),
      ),
      migrationWorkspaces: v.optional(
        PQ_REVIEW
          ? v.pipe(
              v.array(migrationWorkspaceSchema),
              v.minLength(1),
              v.maxLength(256),
              v.check((rows) => new Set(rows.map((row) => row.id)).size === rows.length),
            )
          : v.never(),
      ),
      migrationPeers: v.optional(
        PQ_REVIEW
          ? v.pipe(
              v.array(migrationPeerSchema),
              v.minLength(1),
              v.maxLength(MAX_KEY_UPDATE_GRANTS - 1),
              v.check((rows) => new Set(rows.map((row) => row.deviceId)).size === rows.length),
            )
          : v.never(),
      ),
      recoverySignature: signatureSchema,
      deviceProof: deviceProofSchema,
    }),
  ),
  bundle: keyBundleSchema,
  baseVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  nextAccessKeyVersion: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  grants: v.optional(v.pipe(v.array(deviceKeyGrantSchema), v.maxLength(MAX_KEY_UPDATE_GRANTS))),
});
export type KeysUpdateBody = v.InferOutput<typeof keysUpdateSchema>;

export const keysFenceSchema = checkedObject({
  baseVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
export type KeysFenceBody = v.InferOutput<typeof keysFenceSchema>;

export const approveBodySchema = checkedObject({
  targetKeyFingerprint: fingerprintSchema,
  expectedAccessKeyVersion: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  renewApproval: v.optional(v.boolean(), false),
  grant: deviceKeyGrantSchema,
  oob: v.optional(oobApprovalCommitSchema),
});
export type ApproveBody = v.InferInput<typeof approveBodySchema>;

export const recoverVerifySchema = checkedObject({
  deviceProof: deviceProofSchema,
  recoverySignature: PQ_REVIEW ? v.union([legacySignature, signatureSchema]) : signatureSchema,
  revokeOtherDevices: v.optional(v.boolean(), false),
  grant: v.optional(deviceKeyGrantSchema),
});
export type RecoverVerifyBody = v.InferInput<typeof recoverVerifySchema>;

export const registerRecoveryVerifySchema = checkedObject({
  recoveryPublicKey: recoveryPublicKeySchema,
  deviceProof: deviceProofSchema,
  recoverySignature: signatureSchema,
});
export type RegisterRecoveryVerifyBody = v.InferInput<typeof registerRecoveryVerifySchema>;

export const claimGrantSchema = checkedObject({ deviceProof: deviceProofSchema });
export type ClaimGrantBody = v.InferInput<typeof claimGrantSchema>;

export const selfGrantSchema = checkedObject({ grant: deviceKeyGrantSchema });
export type SelfGrantBody = v.InferInput<typeof selfGrantSchema>;

export const workspaceCreateSchema = checkedObject({
  ...v.pick(workspaceSchema.pipe[1], ["id", "ownerId"]).entries,
  access: workspaceAccessSchema,
  metadata: envelopeSchema,
});

export const workspaceUpdateSchema = checkedObject({
  metadata: envelopeSchema,
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
export type WorkspaceUpdateBody = v.InferInput<typeof workspaceUpdateSchema>;

export const workspaceStopSharingSchema = v.pipe(
  checkedObject({
    access: workspaceAccessSchema,
    metadata: envelopeSchema,
    baseVersion: v.pipe(
      v.number(),
      v.safeInteger(),
      v.minValue(1),
      v.maxValue(Number.MAX_SAFE_INTEGER - 1),
    ),
    history: v.optional(keyHistorySegmentSchema),
  }),
  v.check(({ baseVersion, history, access }) =>
    history
      ? history.kind === "workspace" &&
        history.head.keyVersion === baseVersion + 1 &&
        access.wrappedKey.data.length === 64
      : baseVersion < MAX_LEGACY_KEYS,
  ),
);
export type WorkspaceStopSharingBody = v.InferInput<typeof workspaceStopSharingSchema>;

export const workspaceMemberUpdateSchema = checkedObject({ role: workspaceRoleSchema });
export type WorkspaceMemberUpdateBody = v.InferInput<typeof workspaceMemberUpdateSchema>;

export const invitationTokenSchema = checkedObject({
  id: idSchema,
  token: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/)),
});
export type InvitationTokenBody = v.InferInput<typeof invitationTokenSchema>;

export const workspaceInvitationHistorySchema = checkedObject({
  ...invitationTokenSchema.pipe[1].entries,
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(2)),
  atOrBelow: v.pipe(v.number(), v.safeInteger(), v.minValue(2)),
});
export type WorkspaceInvitationHistoryBody = v.InferInput<typeof workspaceInvitationHistorySchema>;

export const workspaceInvitationCreateSchema = checkedObject({
  ...invitationTokenSchema.pipe[1].entries,
  encryptedKey: envelopeSchema,
  keyVersion: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1)), 1),
  role: v.optional(workspaceRoleSchema, "editor"),
  historyDigest: v.optional(keyHistoryDigestSchema),
});
// Keep the client's explicit keyVersion/role while accepting legacy omissions
// at the server boundary.
export type WorkspaceInvitationCreateBody = v.InferOutput<typeof workspaceInvitationCreateSchema>;

export const workspaceJoinSchema = checkedObject({
  ...invitationTokenSchema.pipe[1].entries,
  membershipId: idSchema,
  access: workspaceAccessSchema,
  keyVersion: v.nonOptional(workspaceSchema.pipe[1].entries.keyVersion),
  historyDigest: v.optional(keyHistoryDigestSchema),
});
export type WorkspaceJoinBody = v.InferInput<typeof workspaceJoinSchema>;

export const workspaceRotateSchema = v.pipe(
  checkedObject({
    rotationId: idSchema,
    baseVersion: v.pipe(
      v.number(),
      v.safeInteger(),
      v.minValue(1),
      v.maxValue(Number.MAX_SAFE_INTEGER - 1),
    ),
    baseMetadata: v.nullable(envelopeSchema),
    metadata: envelopeSchema,
    history: keyHistorySegmentSchema,
    removedMembershipIds: v.pipe(v.array(idSchema), v.maxLength(256)),
    recovery: v.optional(
      checkedStrictObject({ wrap: ownerRecoverySchema, signature: signatureSchema }),
    ),
    checkpoint: workspaceCheckpointSchema,
    grants: v.pipe(
      v.array(workspaceGrantPayloadSchema),
      v.maxLength(MAX_WORKSPACE_ROTATION_DEVICES),
    ),
  }),
  v.check(
    ({ rotationId, baseVersion, metadata, history, removedMembershipIds, checkpoint, grants }) => {
      const nextVersion = baseVersion + 1;
      return (
        history.kind === "workspace" &&
        history.head.keyVersion === nextVersion &&
        checkpoint.rotationId === rotationId &&
        checkpoint.keyVersion === nextVersion &&
        metadata.iv === checkpoint.metadata.iv &&
        metadata.data === checkpoint.metadata.data &&
        JSON.stringify(removedMembershipIds.toSorted()) ===
          JSON.stringify(checkpoint.removedMembershipIds.toSorted()) &&
        checkpoint.historyDigest === history.head.digest &&
        new Set(removedMembershipIds).size === removedMembershipIds.length &&
        grants.every(
          (grant) =>
            grant.keyVersion === nextVersion &&
            grant.historyDigest === history.head.digest &&
            grant.workspaceId === checkpoint.workspaceId,
        )
      );
    },
  ),
);
export type WorkspaceRotateBody = v.InferInput<typeof workspaceRotateSchema>;

export const workspaceGrantClaimSchema = checkedObject({ deviceProof: deviceProofSchema });
export type WorkspaceGrantClaimBody = v.InferInput<typeof workspaceGrantClaimSchema>;

export const syncCursorSchema = v.pipe(
  v.string(),
  v.regex(/^\d+$/),
  v.transform(Number),
  v.safeInteger(),
);
export const syncStreamSchema = v.optional(v.union([v.literal("navigation"), idSchema]));
export const syncWorkspaceSchema = v.optional(idSchema);
export type SyncCursor = v.InferOutput<typeof syncCursorSchema>;
export type SyncWorkspace = v.InferOutput<typeof syncWorkspaceSchema>;
export type SyncStreamBody = {
  cursor: SyncCursor;
  stream: NonNullable<v.InferOutput<typeof syncStreamSchema>>;
  workspaceId?: SyncWorkspace;
};
