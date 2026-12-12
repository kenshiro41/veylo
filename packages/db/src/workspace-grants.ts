import { and, eq, ne, sql, type SQL } from "drizzle-orm";
import * as v from "valibot";
import {
  type Envelope,
  type WorkspaceCheckpoint,
  type WorkspaceKeyGrant,
  type WorkspaceGrantPayload,
  type WorkspaceRecipientDevice,
  workspaceKeyGrantSchema,
  workspaceCheckpointSchema,
  workspaceRecipientDeviceSchema,
} from "@veylo/shared";
import { keyHistorySegmentSchema, type KeyHistorySegment } from "@veylo/shared/key-history";
import {
  devices,
  keyHistorySegments,
  vaults,
  workspaceInvitations,
  workspaceKeyGrants,
  workspaceMembers,
  workspaceRotationCheckpoints,
  workspaces,
} from "./schema";
import { D1WorkspaceInvitationRepository } from "./workspace-invitations";
import { workspaceHistoryMatches } from "./workspace-key-history";

export interface RotateWorkspaceMembersInput {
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

function buildRotationConditions(
  ownerId: string,
  workspaceId: string,
  input: RotateWorkspaceMembersInput,
  authorized: SQL,
) {
  const removedJson = JSON.stringify(input.removedMembershipIds);
  const membersJson = JSON.stringify(input.checkpoint.members);
  const grantsJson = JSON.stringify(input.grants);
  const ownsVault = sql`id = ${workspaceId} and user_id = ${ownerId} and kind = 'workspace'
    and deleted = 0 and key_version = ${input.baseVersion}
    and ${authorized}
    and ${workspaceHistoryMatches(workspaceId, input.baseVersion, input.history.previous?.digest)}
    and exists (select 1 from workspaces w where w.id = ${workspaceId}
      and w.owner_id = ${ownerId} and w.metadata is ${input.baseMetadata && JSON.stringify(input.baseMetadata)}
      and json_extract(w.last_rotation_checkpoint, '$.rotationId') is not ${input.rotationId}
      and (
        (w.last_rotation_checkpoint is null and ${input.checkpoint.previousCheckpointDigest ?? null} is null)
        or exists (select 1 from workspace_rotation_checkpoints cp
          where cp.workspace_id = w.id and cp.key_version = ${input.baseVersion}
            and cp.digest = ${input.checkpoint.previousCheckpointDigest ?? null})
      ))`;
  const noOwnerRemoval = sql`not exists (
    select 1 from json_each(${removedJson}) r
    where not exists (select 1 from workspace_members m
      where m.workspace_id = ${workspaceId} and m.user_id <> ${ownerId} and m.id = r.value)
    and not (
      not exists (select 1 from workspace_members m where m.id = r.value)
      and exists (select 1 from workspaces w, json_each(w.last_rotation_checkpoint, '$.members') cm
        where w.id = ${workspaceId} and w.rotation_pending = 1
          and json_extract(cm.value, '$.membershipId') = r.value
          and json_extract(cm.value, '$.userId') <> ${ownerId})
    )
  )`;
  const membersCovered = sql`not exists (
    select 1 from workspace_members m
    where m.workspace_id = ${workspaceId}
      and not exists (select 1 from json_each(${removedJson}) r where r.value = m.id)
      and not exists (select 1 from json_each(${membersJson}) cm
        where json_extract(cm.value, '$.membershipId') = m.id
          and json_extract(cm.value, '$.userId') = m.user_id
          and (m.user_id <> ${ownerId} or json_extract(cm.value, '$.role') = m.role)
          and m.role = (
            select case when w.last_rotation_checkpoint is null
              then json_extract(cm.value, '$.role')
              else (select json_extract(pm.value, '$.role')
                from json_each(w.last_rotation_checkpoint, '$.members') pm
                where json_extract(pm.value, '$.membershipId') = m.id
                  and json_extract(pm.value, '$.userId') = m.user_id)
              end
            from workspaces w where w.id = m.workspace_id
          ))
  ) and not exists (
    select 1 from json_each(${membersJson}) cm
    where not exists (
      select 1 from workspace_members m
      where m.workspace_id = ${workspaceId}
        and m.id = json_extract(cm.value, '$.membershipId')
        and m.user_id = json_extract(cm.value, '$.userId')
        and not exists (select 1 from json_each(${removedJson}) r where r.value = m.id)
    )
  )`;
  const grantsCovered = sql`not exists (
    select 1 from json_each(${grantsJson}) g
    where not exists (
      select 1 from json_each(${membersJson}) cm
      inner join devices d on d.user_id = json_extract(cm.value, '$.userId')
      where json_extract(cm.value, '$.membershipId') = json_extract(g.value, '$.membershipId')
        and json_extract(cm.value, '$.userId') = json_extract(g.value, '$.targetUserId')
        and d.id = json_extract(g.value, '$.targetDeviceId')
        and d.status = 'approved'
        and d.key_fingerprint = json_extract(g.value, '$.targetKeyFingerprint')
    )
  ) and not exists (
    select 1 from json_each(${membersJson}) cm
    inner join devices d on d.user_id = json_extract(cm.value, '$.userId')
    where d.status = 'approved'
      and not exists (
        select 1 from json_each(${grantsJson}) g
        where json_extract(g.value, '$.membershipId') = json_extract(cm.value, '$.membershipId')
          and json_extract(g.value, '$.targetDeviceId') = d.id
      )
  ) and not exists (
    select 1 from json_each(${membersJson}) cm
    where not exists (select 1 from json_each(${grantsJson}) g
      where json_extract(g.value, '$.membershipId') = json_extract(cm.value, '$.membershipId'))
  )`;
  return { removedJson, grantsJson, ownsVault, noOwnerRemoval, membersCovered, grantsCovered };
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

function buildRotationStatements(
  db: D1WorkspaceGrantRepository["db"],
  workspaceId: string,
  params: {
    ownerId: string;
    keyVersion: number;
    input: RotateWorkspaceMembersInput;
    segment: KeyHistorySegment;
    authorized: SQL;
  },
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
  return [
    db
      .update(vaults)
      .set({ keyVersion, updatedAt: Date.now() })
      .where(and(ownsVault, noOwnerRemoval, membersCovered, grantsCovered)),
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
    db
      .delete(workspaceInvitations)
      .where(and(eq(workspaceInvitations.workspaceId, workspaceId), committed)),
    db
      .delete(workspaceKeyGrants)
      .where(and(eq(workspaceKeyGrants.workspaceId, workspaceId), committed)),
    insertRotatedWorkspaceGrants(db, workspaceId, { keyVersion, grantsJson, committed }),
  ] as const;
}

export class D1WorkspaceGrantRepository extends D1WorkspaceInvitationRepository {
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
    return row ? v.parse(workspaceCheckpointSchema, row.checkpoint) : undefined;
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
