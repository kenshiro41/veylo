import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import {
  type Envelope,
  type MigrationWorkspace,
  type DeviceKeyGrant,
  type KeyBundle,
  type OwnerRecoveryWrap,
} from "@veylo/shared";
import { databaseNow } from "./authorization";
import { users, devices, sessions, workspaces } from "./schema";

interface Replacement {
  deviceId: string;
  previousKeys: { signPublicKey: string; encryptPublicKey: string };
  keys: { signPublicKey: string; encryptPublicKey: string; keyFingerprint: string };
}
export interface KeyUpdateOptions {
  nextAccessKeyVersion?: number;
  recoveryChange?: {
    workspaceRecovery?: OwnerRecoveryWrap[];
    previous: string;
    next: string;
    migration?: Replacement & {
      displayName?: { previous: Envelope; next: Envelope };
      workspaces?: MigrationWorkspace[];
      peers?: (Replacement & { expiresAt: number })[];
    };
  };
  grants?: DeviceKeyGrant[];
}

export function keyUpdateSet(bundle: KeyBundle, baseVersion: number, options?: KeyUpdateOptions) {
  return {
    bundle,
    bundleVersion: baseVersion + 1,
    ...(options?.recoveryChange?.migration?.displayName
      ? { encryptedDisplayName: options.recoveryChange.migration.displayName.next }
      : {}),
    ...(options?.recoveryChange?.migration ? { minDeviceSuite: 2 } : {}),
    ...(options?.recoveryChange ? { recoveryPublicKey: options.recoveryChange.next } : {}),
    ...(options?.nextAccessKeyVersion !== undefined
      ? { accessKeyVersion: options.nextAccessKeyVersion }
      : {}),
  };
}

export function grantUpdateConditions(userId: string, options?: KeyUpdateOptions) {
  const nextVersion = options?.nextAccessKeyVersion;
  if (!options?.grants) {
    return nextVersion === undefined && !options?.recoveryChange ? [] : [sql`0`];
  }
  const conditions = [];
  if (options.recoveryChange) {
    const wraps = options.recoveryChange.workspaceRecovery ?? [];
    const rows = JSON.stringify(wraps);
    conditions.push(
      sql`(select count(*) from workspace_recovery where owner_id = ${userId}) = ${wraps.length}
        and not exists (select 1 from workspace_recovery r where r.owner_id = ${userId}
          and (r.recovery_version <> coalesce(json_extract(users.bundle, '$.passkeyAccess.recoveryVersion'), 1)
            or not exists (select 1 from json_each(${rows}) e
              where json_extract(e.value, '$.workspaceId') = r.workspace_id
              and json_extract(e.value, '$.keyVersion') = r.key_version
              and json_extract(e.value, '$.checkpointDigest') = r.checkpoint_digest
              and json_extract(e.value, '$.recoveryVersion') = r.recovery_version + 1
              and json_extract(e.value, '$.wrappedKey.data') <> json_extract(r.wrapped_key, '$.data'))))`,
      eq(users.recoveryPublicKey, options.recoveryChange.previous),
      sql`not exists (select 1 from devices d where d.user_id = ${userId} and d.status = 'approved'
        and (d.sign_public_key is null or d.encrypt_public_key is null))`,
    );
  }
  conditions.push(...migrationConditions(userId, options));
  if (nextVersion !== undefined) conditions.push(eq(users.accessKeyVersion, nextVersion - 1));
  const targets = JSON.stringify(
    options.grants.map(({ targetDeviceId, accessKeyVersion }) => ({
      targetDeviceId,
      accessKeyVersion,
    })),
  );
  conditions.push(
    sql`not exists (
      select 1 from json_each(${targets}) as entry
      where json_extract(entry.value, '$.accessKeyVersion') is not coalesce(${nextVersion ?? null}, ${users.accessKeyVersion})
        or not exists (select 1 from devices d
          where d.id = json_extract(entry.value, '$.targetDeviceId')
            and d.user_id = ${userId} and d.status = 'approved')
    )`,
  );
  if (nextVersion !== undefined) {
    conditions.push(
      sql`not exists (
        select 1 from devices d
        where d.user_id = ${userId} and d.status = 'approved'
          and d.sign_public_key is not null and d.encrypt_public_key is not null
          and not exists (select 1 from json_each(${targets}) as entry
            where json_extract(entry.value, '$.targetDeviceId') = d.id)
      )`,
    );
  }
  return conditions;
}

export function ownedVaultsCondition(userId: string, bundle: KeyBundle) {
  return sql`not exists (
    select 1 from json_each(${JSON.stringify(bundle.vaults)}) as entry
    where not exists (select 1 from vaults
      where id = json_extract(entry.value, '$.id')
        and user_id = ${userId}
        and kind <> 'workspace')
  )`;
}

function migrationConditions(userId: string, options: KeyUpdateOptions) {
  const conditions = [];
  const migration = options.recoveryChange?.migration;
  if (migration) {
    const owned = migration.workspaces ?? [];
    const peers = (migration.peers ?? []).map(({ deviceId, previousKeys, expiresAt }) => ({
      deviceId,
      ...previousKeys,
      expiresAt,
    }));
    conditions.push(
      eq(users.minDeviceSuite, 1),
      migration.displayName
        ? sql`json_extract(users.encrypted_display_name, '$.iv') = ${migration.displayName.previous.iv}
          and json_extract(users.encrypted_display_name, '$.data') = ${migration.displayName.previous.data}
          and ${migration.displayName.next.data} <> ${migration.displayName.previous.data}`
        : sql`users.encrypted_display_name is null`,
      sql`(select count(*) from devices where user_id=${userId} and status='approved')=${peers.length + 1}
    and not exists (select 1 from json_each(${JSON.stringify(peers)}) e
      where json_extract(e.value,'$.expiresAt') <= ${databaseNow} or not exists (
       select 1 from devices d where d.user_id=${userId} and d.status='approved'
       and d.id=json_extract(e.value,'$.deviceId')
       and d.sign_public_key=json_extract(e.value,'$.signPublicKey')
       and d.encrypt_public_key=json_extract(e.value,'$.encryptPublicKey')))`,
      sql`exists (select 1 from devices d where d.user_id = ${userId} and d.id = ${migration.deviceId}
        and d.status='approved' and d.sign_public_key = ${migration.previousKeys.signPublicKey}
        and d.encrypt_public_key = ${migration.previousKeys.encryptPublicKey})`,
      sql`(select count(*) from vaults v where v.kind='workspace' and v.deleted=0 and v.user_id=${userId})=${owned.length}
      and not exists (select 1 from json_each(${JSON.stringify(owned)}) e where not exists (
       select 1 from vaults v join workspaces w on w.id=v.id
       where v.kind='workspace' and v.deleted=0 and v.user_id=${userId} and w.owner_id=${userId}
       and v.id=json_extract(e.value,'$.id') and v.key_version=json_extract(e.value,'$.keyVersion')
       and ((w.last_rotation_checkpoint is null and json_extract(e.value,'$.checkpointDigest') is null)
        or exists (select 1 from workspace_rotation_checkpoints cp where cp.workspace_id=w.id
         and cp.key_version=v.key_version and cp.checkpoint=w.last_rotation_checkpoint
         and cp.digest=json_extract(e.value,'$.checkpointDigest')))))`,
    );
  }

  return conditions;
}

export function migrateDevice(
  db: DrizzleD1Database,
  userId: string,
  options: KeyUpdateOptions,
  sessionId: string | undefined,
) {
  const migration = options.recoveryChange?.migration;
  if (!migration) return [];
  if (!sessionId) throw new Error("SESSION_EXPIRED");
  return [
    // Include the initiating session unchanged so changes() stays positive even with no peers.
    db
      .update(sessions)
      .set({ expiresAt: sql`case when id = ${sessionId} then expires_at else 0 end` })
      .where(and(eq(sessions.userId, userId), sql`changes() = 1`)),
    db
      .update(devices)
      .set(migration.keys)
      .where(
        and(eq(devices.id, migration.deviceId), eq(devices.userId, userId), sql`changes() > 0`),
      ),
    ...(migration.peers ?? []).map((peer) =>
      db
        .update(devices)
        .set(peer.keys)
        .where(and(eq(devices.id, peer.deviceId), eq(devices.userId, userId), sql`changes() = 1`)),
    ),
    ...(migration.workspaces?.length
      ? [
          db
            .update(workspaces)
            .set({ rotationPending: true })
            .where(
              and(
                eq(workspaces.ownerId, userId),
                sql`changes()=1 and workspaces.id in (select json_extract(value,'$.id') from json_each(${JSON.stringify(migration.workspaces)}))`,
              ),
            ),
        ]
      : []),
  ];
}
