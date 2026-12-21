import { eq, sql } from "drizzle-orm";
import { type DeviceKeyGrant, type KeyBundle } from "@veylo/shared";
import { users } from "./schema";

export interface KeyUpdateOptions {
  nextAccessKeyVersion?: number;
  recoveryChange?: { previous: string; next: string };
  grants?: DeviceKeyGrant[];
}

export function keyUpdateSet(bundle: KeyBundle, baseVersion: number, options?: KeyUpdateOptions) {
  return {
    bundle,
    bundleVersion: baseVersion + 1,
    ...(options?.recoveryChange ? { recoveryPublicKey: options.recoveryChange.next } : {}),
    ...(options?.nextAccessKeyVersion !== undefined
      ? { accessKeyVersion: options.nextAccessKeyVersion }
      : {}),
  };
}

export function grantUpdateConditions(userId: string, options?: KeyUpdateOptions) {
  const nextVersion = options?.nextAccessKeyVersion;
  if (!options?.grants) return nextVersion === undefined ? [] : [sql`0`];
  const conditions = [];
  if (options.recoveryChange) {
    conditions.push(
      eq(users.recoveryPublicKey, options.recoveryChange.previous),
      sql`not exists (select 1 from devices d where d.user_id = ${userId} and d.status = 'approved'
        and (d.sign_public_key is null or d.encrypt_public_key is null))`,
    );
  }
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
