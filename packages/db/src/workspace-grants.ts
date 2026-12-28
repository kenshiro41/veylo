import { and, eq, ne, sql, type SQL } from "drizzle-orm";
import * as v from "valibot";
import {
  type Envelope,
  type OwnerRecoveryWrap,
  type WorkspaceCheckpoint,
  type WorkspaceKeyGrant,
  type WorkspaceGrantPayload,
  type WorkspaceRecipientDevice,
  workspaceKeyGrantSchema,
  historicalCheckpointSchema,
  workspaceRecipientDeviceSchema,
} from "@veylo/shared";
import { keyHistorySegmentSchema, type KeyHistorySegment } from "@veylo/shared/key-history";
import { MAX_OWNER_RECOVERY_WRAPS } from "@veylo/shared/requests";
import {
  devices,
  keyHistorySegments,
  vaults,
  workspaceInvitations,
  workspaceKeyGrants,
  workspaceMembers,
  workspaceRotationCheckpoints,
  workspaceRecovery,
  workspaces,
} from "./schema";
import { D1WorkspaceInvitationRepository } from "./workspace-invitations";
import { deleteRemovedWorkspaceProfiles } from "./workspace-profiles";
import { buildRotationConditions } from "./workspace-rotation-conditions";

export interface RotateWorkspaceMembersInput {
  recovery?: { wrap: OwnerRecoveryWrap; publicKey: string };
  rotationId: string;
  requestDigest: string;
  checkpointDigest: string;
  baseVersion: number;
  baseMetadata: Envelope | null;
  metadata: Envelope;
  history: KeyHistorySegment;
  removedMembershipIds: string[];
  checkpoint: WorkspaceCheckpoint;
  grants: WorkspaceGrantPayload[];
}

function insertRotatedWorkspaceGrants(
  db: D1WorkspaceGrantRepository["db"],
  workspaceId: string,
  params: { keyVersion: number; grantsJson: string; committed: SQL },
) {
  const { keyVersion, grantsJson, committed } = params;
  return db.insert(workspaceKeyGrants).select(
    sql`select
      json_extract(g.value, '$.id'),
      ${workspaceId},
      ${keyVersion},
      json_extract(g.value, '$.membershipId'),
      json_extract(g.value, '$.targetUserId'),
      json_extract(g.value, '$.targetDeviceId'),
      json_extract(g.value, '$.targetKeyFingerprint'),
      json_extract(g.value, '$.approverDeviceId'),
      json_extract(g.value, '$.approverSignPublicKey'),
      json_extract(g.value, '$.approverKeyFingerprint'),
      json_extract(g.value, '$.suite'),
      json_extract(g.value, '$.ephemeralPublicKey'),
      json_extract(g.value, '$.wrappedKey'),
      json_extract(g.value, '$.signature'),
      cast(json_extract(g.value, '$.createdAt') as integer)
    from json_each(${grantsJson}) g where ${committed}`,
  );
}

type RotationParams = {
  ownerId: string;
  keyVersion: number;
  input: RotateWorkspaceMembersInput;
  segment: KeyHistorySegment;
  authorized: SQL;
};

function buildRotationStatements(
  db: D1WorkspaceGrantRepository["db"],
  workspaceId: string,
  params: RotationParams,
) {
  const { ownerId, keyVersion, input, segment, authorized } = params;
  const { removedJson, grantsJson, ownsVault, noOwnerRemoval, membersCovered, grantsCovered } =
    buildRotationConditions(ownerId, workspaceId, { ...input, history: segment }, authorized);
  const commitId = crypto.randomUUID();
  const committed = sql`exists (
    select 1 from workspaces w inner join vaults v on v.id = w.id
    where w.id = ${workspaceId} and w.last_rotation_commit = ${commitId}
      and w.last_rotation_digest = ${input.requestDigest} and v.key_version = ${keyVersion}
  )`;
  const recovery = rotationRecovery(db, workspaceId, params, committed);
  return [
    db
      .update(vaults)
      .set({ keyVersion, updatedAt: Date.now() })
      .where(and(ownsVault, noOwnerRemoval, membersCovered, grantsCovered, recovery.matches)),
    db
      .update(workspaces)
      .set({
        metadata: input.metadata,
        rotationPending: false,
        lastRotationCommit: commitId,
        lastRotationCheckpoint: input.checkpoint,
        lastRotationDigest: input.requestDigest,
      })
      .where(
        and(
          eq(workspaces.id, workspaceId),
          eq(workspaces.ownerId, ownerId),
          sql`exists (select 1 from vaults where id = ${workspaceId} and key_version = ${keyVersion})`,
          sql`changes() = 1`,
        ),
      ),
    db
      .insert(keyHistorySegments)
      .select(
        sql`select ${workspaceId}, ${keyVersion}, ${JSON.stringify(segment)} where ${committed}`,
      ),
    db.insert(workspaceRotationCheckpoints).select(
      sql`select ${workspaceId}, ${keyVersion}, ${input.checkpointDigest},
        ${JSON.stringify(input.checkpoint)} where ${committed}`,
    ),
    db
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          ne(workspaceMembers.userId, ownerId),
          committed,
          sql`${workspaceMembers.id} in (select value from json_each(${removedJson}))`,
        ),
      ),
    db
      .update(workspaceMembers)
      .set({
        role: sql`(select json_extract(cm.value, '$.role')
          from json_each(${JSON.stringify(input.checkpoint.members)}) cm
          where json_extract(cm.value, '$.membershipId') = ${workspaceMembers.id})`,
      })
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), committed)),
    ...admissionStatements(db, workspaceId, input, committed),
    db
      .delete(workspaceInvitations)
      .where(and(eq(workspaceInvitations.workspaceId, workspaceId), committed)),
    db
      .delete(workspaceKeyGrants)
      .where(and(eq(workspaceKeyGrants.workspaceId, workspaceId), committed)),
    deleteRemovedWorkspaceProfiles(db, workspaceId, committed),
    insertRotatedWorkspaceGrants(db, workspaceId, { keyVersion, grantsJson, committed }),
    ...recovery.statements,
  ] as const;
}

function rotationRecovery(
  db: D1WorkspaceGrantRepository["db"],
  workspaceId: string,
  { ownerId, input }: RotationParams,
  committed: SQL,
) {
  const { recovery } = input;
  if (!recovery) {
    return {
      matches: sql`not exists (select 1 from workspace_recovery where workspace_id = ${workspaceId})`,
      statements: [],
    };
  }
  const { wrap, publicKey } = recovery;
  const resetGuard = input.checkpoint.ownerReset
    ? sql`and exists (
    select 1 from workspace_recovery r join workspaces w on w.id=r.workspace_id where r.workspace_id=${workspaceId} and r.owner_id=u.id and w.rotation_pending=1
      and r.key_version=${input.baseVersion} and r.recovery_version=${wrap.recoveryVersion}
      and r.checkpoint_digest=${input.checkpoint.previousCheckpointDigest ?? null}
      and not exists (select 1 from workspace_key_grants g where g.workspace_id=r.workspace_id and g.target_user_id=u.id)
  )`
    : sql``;
  return {
    matches: sql`exists (select 1 from users u where u.id = ${ownerId} and u.recovery_public_key = ${publicKey} ${resetGuard}
      and (select count(*) from workspace_recovery r
        where r.owner_id = u.id and r.workspace_id <> ${workspaceId}) < ${MAX_OWNER_RECOVERY_WRAPS}
      and coalesce(json_extract(u.bundle, '$.passkeyAccess.recoveryVersion'), 1) = ${wrap.recoveryVersion})`,
    statements: [
      db
        .delete(workspaceRecovery)
        .where(and(eq(workspaceRecovery.workspaceId, workspaceId), committed)),
      db.insert(workspaceRecovery).select(sql`select ${workspaceId}, ${ownerId}, ${wrap.keyVersion},
        ${input.checkpointDigest}, ${wrap.recoveryVersion}, ${JSON.stringify(wrap.wrappedKey)} where ${committed}`),
    ],
  };
}

export class D1WorkspaceGrantRepository extends D1WorkspaceInvitationRepository {
  ownerRecoveryWraps(ownerId: string) {
    return this.db
      .select({
        workspaceId: workspaceRecovery.workspaceId,
        keyVersion: workspaceRecovery.keyVersion,
        checkpointDigest: workspaceRecovery.checkpointDigest,
        recoveryVersion: workspaceRecovery.recoveryVersion,
        wrappedKey: workspaceRecovery.wrappedKey,
      })
      .from(workspaceRecovery)
      .where(and(eq(workspaceRecovery.ownerId, ownerId), this.authorized(ownerId)));
  }

  async listWorkspaceRecipients(
    ownerId: string,
    workspaceId: string,
  ): Promise<WorkspaceRecipientDevice[]> {
    const rows = await this.db
      .select({
        membershipId: workspaceMembers.id,
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
        deviceId: devices.id,
        keyFingerprint: devices.keyFingerprint,
        signPublicKey: devices.signPublicKey,
        encryptPublicKey: devices.encryptPublicKey,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .innerJoin(vaults, eq(vaults.id, workspaces.id))
      .innerJoin(devices, eq(devices.userId, workspaceMembers.userId))
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaces.ownerId, ownerId),
          eq(vaults.userId, ownerId),
          eq(vaults.kind, "workspace"),
          eq(vaults.deleted, false),
          eq(devices.status, "approved"),
          this.authorized(ownerId),
        ),
      );
    return v.parse(
      v.array(workspaceRecipientDeviceSchema),
      rows.filter(
        ({ keyFingerprint, signPublicKey, encryptPublicKey }) =>
          keyFingerprint && signPublicKey && encryptPublicKey,
      ),
    );
  }

  private async lastWorkspaceRotation(ownerId: string, workspaceId: string) {
    return this.db
      .select({
        rotationId: sql<
          string | null
        >`json_extract(${workspaces.lastRotationCheckpoint}, '$.rotationId')`,
        lastRotationDigest: workspaces.lastRotationDigest,
      })
      .from(workspaces)
      .innerJoin(vaults, eq(vaults.id, workspaces.id))
      .where(
        and(
          eq(workspaces.id, workspaceId),
          eq(vaults.userId, ownerId),
          eq(vaults.kind, "workspace"),
          eq(vaults.deleted, false),
        ),
      )
      .get();
  }

  async rotateWorkspaceMembers(
    ownerId: string,
    workspaceId: string,
    input: RotateWorkspaceMembersInput,
  ): Promise<"committed" | "replayed" | "conflict"> {
    const wrap = input.recovery?.wrap;
    if (input.checkpoint.ownerReset && !wrap) return "conflict";
    if (
      wrap &&
      (wrap.workspaceId !== workspaceId ||
        wrap.keyVersion !== input.baseVersion + 1 ||
        wrap.checkpointDigest !== input.checkpointDigest)
    ) {
      return "conflict";
    }
    const existing = await this.lastWorkspaceRotation(ownerId, workspaceId);
    if (existing?.rotationId === input.rotationId) {
      await this.assertAuthorized(ownerId);
      return existing.lastRotationDigest === input.requestDigest ? "replayed" : "conflict";
    }
    const keyVersion = input.baseVersion + 1;
    const segment = v.parse(keyHistorySegmentSchema, input.history);
    const statements = buildRotationStatements(this.db, workspaceId, {
      ownerId,
      keyVersion,
      input,
      segment,
      authorized: this.authorized(ownerId),
    });
    const [vaultUpdate] = await this.db.batch(statements);
    if (vaultUpdate.meta.changes === 0) {
      await this.assertAuthorized(ownerId);
      const winner = await this.lastWorkspaceRotation(ownerId, workspaceId);
      return winner?.rotationId === input.rotationId &&
        winner.lastRotationDigest === input.requestDigest
        ? "replayed"
        : "conflict";
    }
    return "committed";
  }

  async workspaceCheckpointAt(userId: string, workspaceId: string, generation: number) {
    const row = await this.db
      .select({ checkpoint: workspaceRotationCheckpoints.checkpoint })
      .from(workspaceRotationCheckpoints)
      .innerJoin(vaults, eq(vaults.id, workspaceRotationCheckpoints.workspaceId))
      .innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, vaults.id))
      .where(
        and(
          eq(workspaceRotationCheckpoints.workspaceId, workspaceId),
          eq(workspaceRotationCheckpoints.keyVersion, generation),
          eq(workspaceMembers.userId, userId),
          eq(vaults.kind, "workspace"),
          eq(vaults.deleted, false),
          this.authorized(userId),
        ),
      )
      .get();
    return row ? v.parse(historicalCheckpointSchema, row.checkpoint) : undefined;
  }

  async claimWorkspaceKeyGrant(
    userId: string,
    deviceId: string,
    workspaceId: string,
  ): Promise<WorkspaceKeyGrant | undefined> {
    const row = await this.db
      .select({
        id: workspaceKeyGrants.id,
        suite: workspaceKeyGrants.suite,
        workspaceId: workspaceKeyGrants.workspaceId,
        keyVersion: workspaceKeyGrants.keyVersion,
        historyDigest: sql<
          string | null
        >`json_extract(${workspaces.lastRotationCheckpoint}, '$.historyDigest')`,
        membershipId: workspaceKeyGrants.membershipId,
        targetUserId: workspaceKeyGrants.targetUserId,
        targetDeviceId: workspaceKeyGrants.targetDeviceId,
        targetKeyFingerprint: workspaceKeyGrants.targetKeyFingerprint,
        approverDeviceId: workspaceKeyGrants.approverDeviceId,
        approverSignPublicKey: workspaceKeyGrants.approverSignPublicKey,
        approverKeyFingerprint: workspaceKeyGrants.approverKeyFingerprint,
        ephemeralPublicKey: workspaceKeyGrants.ephemeralPublicKey,
        wrappedKey: workspaceKeyGrants.wrappedKey,
        checkpoint: workspaces.lastRotationCheckpoint,
        signature: workspaceKeyGrants.signature,
        createdAt: workspaceKeyGrants.createdAt,
      })
      .from(workspaceKeyGrants)
      .innerJoin(workspaces, eq(workspaces.id, workspaceKeyGrants.workspaceId))
      .innerJoin(vaults, eq(vaults.id, workspaceKeyGrants.workspaceId))
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.id, workspaceKeyGrants.membershipId),
          eq(workspaceMembers.workspaceId, workspaceKeyGrants.workspaceId),
          eq(workspaceMembers.userId, userId),
        ),
      )
      .innerJoin(
        devices,
        and(
          eq(devices.id, workspaceKeyGrants.targetDeviceId),
          eq(devices.userId, userId),
          eq(devices.status, "approved"),
          eq(devices.keyFingerprint, workspaceKeyGrants.targetKeyFingerprint),
        ),
      )
      .where(
        and(
          eq(workspaceKeyGrants.workspaceId, workspaceId),
          eq(workspaceKeyGrants.targetUserId, userId),
          eq(workspaceKeyGrants.targetDeviceId, deviceId),
          eq(vaults.kind, "workspace"),
          eq(vaults.deleted, false),
          eq(vaults.keyVersion, workspaceKeyGrants.keyVersion),
          this.authorized(userId),
          this.sessionId === undefined
            ? sql`1`
            : sql`exists (
            select 1 from sessions where id = ${this.sessionId} and device_id = ${deviceId}
          )`,
        ),
      )
      .get();
    if (!row) {
      await this.assertAuthorized(userId);
      return undefined;
    }
    return v.parse(workspaceKeyGrantSchema, row);
  }
}

function admissionStatements(
  db: D1WorkspaceGrantRepository["db"],
  workspaceId: string,
  input: RotateWorkspaceMembersInput,
  committed: SQL,
) {
  const joining = input.checkpoint.admission?.recipient;
  if (!joining) return [];
  return [
    db.insert(workspaceMembers).select(sql`select ${joining.membershipId}, ${workspaceId},
      ${joining.userId}, 'null', ${joining.role}, ${input.baseVersion + 1} where ${committed}`),
  ];
}
