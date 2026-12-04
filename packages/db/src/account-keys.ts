import { eq, sql } from "drizzle-orm";
import { type DeviceKeyGrant, type KeyBundle } from "@veylo/shared";
import { users } from "./schema";

export function keyUpdateSet(
  bundle: KeyBundle,
  baseVersion: number,
  options?: { nextAccessKeyVersion?: number },
) {
  return {
    bundle,
    bundleVersion: baseVersion + 1,
    ...(options?.nextAccessKeyVersion !== undefined
      ? { accessKeyVersion: options.nextAccessKeyVersion }
      : {}),
  };
}

export function grantUpdateConditions(
  userId: string,
  options?: { nextAccessKeyVersion?: number; grants?: DeviceKeyGrant[] },
) {
  const conditions = [];
  if (options?.nextAccessKeyVersion !== undefined)
    conditions.push(eq(users.accessKeyVersion, options.nextAccessKeyVersion - 1));
  if (!options?.grants) return conditions;
  const targetIds = JSON.stringify(options.grants.map((g) => g.targetDeviceId));
  conditions.push(
    sql`not exists (
      select 1 from json_each(${targetIds}) as entry
      where not exists (select 1 from devices d
        where d.id = entry.value and d.user_id = ${userId} and d.status = 'approved')
    )`,
  );
  if (options.nextAccessKeyVersion !== undefined)
    conditions.push(
      sql`not exists (
        select 1 from devices d
        where d.user_id = ${userId} and d.status = 'approved'
          and d.sign_public_key is not null and d.encrypt_public_key is not null
          and not exists (select 1 from json_each(${targetIds}) as entry where entry.value = d.id)
      )`,
    );
  return conditions;
}

export function vaultUpdateCondition(
  userId: string,
  bundle: KeyBundle,
  options?: { nextAccessKeyVersion?: number; grants?: DeviceKeyGrant[] },
) {
  const nextAccessKeyVersion = options?.grants ? options.nextAccessKeyVersion : null;
  return sql`not exists (
    select 1 from json_each(${JSON.stringify(bundle.vaults)}) as entry
    where not exists (select 1 from vaults
      where id = json_extract(entry.value, '$.id')
        and user_id = ${userId}
        and kind <> 'workspace'
        and (key_version >= json_extract(entry.value, '$.keyVersion')
          or json_type(${users.bundle}, '$.passkeyAccess') is not 'object'
          or (${nextAccessKeyVersion ?? null} = ${users.accessKeyVersion} + 1
            and ${bundle.passkeyAccess?.keyVersion ?? 1} = ${users.accessKeyVersion} + 1)))
  )`;
}
