import { eq, sql } from "drizzle-orm";
import { type DeviceKeyGrant, type KeyBundle } from "@veylo/shared";
import { users } from "./schema";

export function keyUpdateSet(
  bundle: KeyBundle,
  baseVersion: number,
  options?: { recoveryPublicKey?: string; nextAccessKeyVersion?: number },
) {
  return {
    bundle,
    bundleVersion: baseVersion + 1,
    ...(options?.recoveryPublicKey ? { recoveryPublicKey: options.recoveryPublicKey } : {}),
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
