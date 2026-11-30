import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";
import { type Envelope, type KeyBundle, keyBundleSchema } from "@veylo/shared";
import { D1DeviceRepository } from "./device-accounts";
import { users, sessions, passkeys } from "./schema";

export type Credential = Pick<
  typeof passkeys.$inferInsert,
  "id" | "publicKey" | "counter" | "transports"
> & {
  name?: string;
  deviceType?: string | null;
  backedUp?: boolean;
};

export class D1PasskeyRepository extends D1DeviceRepository {
  async updateDisplayName(userId: string, encryptedDisplayName: Envelope) {
    const result = await this.db
      .update(users)
      .set({ encryptedDisplayName })
      .where(and(eq(users.id, userId), this.authorized(userId)))
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result.meta.changes === 1;
  }
  passkey(id: string) {
    return this.db.select().from(passkeys).where(eq(passkeys.id, id)).get();
  }
  passkeyIds(userId: string) {
    return this.db
      .select({ id: passkeys.id })
      .from(passkeys)
      .where(eq(passkeys.userId, userId))
      .all();
  }
  passkeyCredentials(userId: string) {
    return this.db
      .select({ id: passkeys.id, transports: passkeys.transports })
      .from(passkeys)
      .where(eq(passkeys.userId, userId))
      .all();
  }
  async addPasskey(userId: string, credential: Credential) {
    const result = await this.db
      .insert(passkeys)
      .select(sql`select ${credential.id}, ${userId}, ${credential.publicKey},
        ${credential.counter}, ${JSON.stringify(credential.transports)}, ${Date.now()},
        ${credential.name ?? ""}, ${credential.deviceType ?? null},
        ${Number(credential.backedUp ?? false)}, null
        where ${this.authorized(userId)}`)
      .onConflictDoNothing()
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result.meta.changes === 1;
  }
  async addUnlockPasskey(
    userId: string,
    credential: Credential,
    bundle: KeyBundle,
    baseVersion: number,
  ) {
    const access = bundle.passkeyAccess;
    const credentialsJson = JSON.stringify(access?.credentials ?? []);
    // Only the credential insert reports a single change. Updating users also runs the vault key trigger.
    const [, inserted] = await this.db.batch([
      this.db
        .update(users)
        .set({ bundle, bundleVersion: baseVersion + 1 })
        .where(
          and(
            eq(users.id, userId),
            eq(users.bundleVersion, baseVersion),
            this.authorized(userId),
            sql`${access ? 1 : 0} = 1`,
            eq(users.accessKeyVersion, access?.keyVersion ?? 1),
            sql`not exists (select 1 from passkeys where id = ${credential.id})`,
            sql`exists (
              select 1 from json_each(${credentialsJson}) as entry
              where json_extract(entry.value, '$.id') = ${credential.id}
            )`,
            sql`not exists (
              select 1 from json_each(${credentialsJson}) as entry
              where json_extract(entry.value, '$.id') <> ${credential.id}
                and not exists (select 1 from passkeys
                  where user_id = ${userId} and id = json_extract(entry.value, '$.id'))
            )`,
            sql`not exists (
              select 1 from json_each(${JSON.stringify(bundle.vaults)}) as entry
              where not exists (select 1 from vaults
                where id = json_extract(entry.value, '$.id')
                  and user_id = ${userId}
                  and kind <> 'workspace')
            )`,
          ),
        ),
      this.db.insert(passkeys)
        .select(sql`select ${credential.id}, ${userId}, ${credential.publicKey},
        ${credential.counter}, ${JSON.stringify(credential.transports)}, ${Date.now()},
        ${credential.name ?? ""}, ${credential.deviceType ?? null},
        ${Number(credential.backedUp ?? false)}, null where changes() = 1`),
    ]);
    if (inserted.meta.changes === 0) await this.assertAuthorized(userId);
    return inserted.meta.changes === 1;
  }
  async revokePasskey(
    userId: string,
    id: string,
    current: { bundle: KeyBundle; bundleVersion: number },
  ) {
    const { bundle, bundleVersion } = current;
    const access = bundle.passkeyAccess;
    const credentials = access?.credentials.filter((entry) => entry.id !== id);
    const next =
      access && credentials
        ? v.parse(keyBundleSchema, { ...bundle, passkeyAccess: { ...access, credentials } })
        : bundle;
    const [, removed] = await this.db.batch([
      this.db
        .update(users)
        .set({ bundle: next, bundleVersion: bundleVersion + 1 })
        .where(
          and(
            eq(users.id, userId),
            eq(users.bundleVersion, bundleVersion),
            this.authorized(userId),
            sql`exists (select 1 from passkeys where id = ${id} and user_id = ${userId})
            and (select count(*) from passkeys where user_id = ${userId}) > 1`,
          ),
        ),
      this.db
        .delete(passkeys)
        .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId), sql`changes() = 1`)),
      this.db
        .delete(sessions)
        .where(
          and(
            eq(sessions.userId, userId),
            sql`(${sessions.credentialId} = ${id} or ${sessions.credentialId} is null)`,
            sql`changes() = 1`,
          ),
        ),
    ]);
    if (removed.meta.changes === 0) await this.assertAuthorized(userId);
    return removed.meta.changes === 1;
  }
}
