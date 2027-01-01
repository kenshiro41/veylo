import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";
import { type Envelope, type KeyBundle, keyBundleSchema } from "@veylo/shared";
import { ownedVaultsCondition } from "./account-keys";
import { D1DeviceRepository } from "./device-accounts";
import { attachments, passkeys, sessions, users } from "./schema";
import { chargeWrite, handleBudgetError, writeCost } from "./write-budget";

export type Credential = Pick<
  typeof passkeys.$inferInsert,
  "id" | "publicKey" | "counter" | "transports"
> & {
  name?: string;
  deviceType?: string | null;
  backedUp?: boolean;
};

export class D1PasskeyRepository extends D1DeviceRepository {
  async updateDisplayName(userId: string, encryptedDisplayName: Envelope, keyVersion?: number) {
    const result = await this.db
      .update(users)
      .set({ encryptedDisplayName })
      .where(
        and(
          eq(users.id, userId),
          this.authorized(userId),
          keyVersion === undefined
            ? eq(users.minDeviceSuite, 1)
            : sql`exists (select 1 from vaults v where v.user_id = ${userId}
          and v.kind = 'notes' and v.deleted = 0 and v.key_version = ${keyVersion})`,
        ),
      )
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result.meta.changes === 1;
  }
  async updateAccountAvatar(
    userId: string,
    input: {
      encryptedAvatar: Envelope;
      avatarId: string;
      vaultId: string;
      keyVersion: number;
      objectKey: string;
      bytes: number;
    },
  ): Promise<{ updated: boolean; previousObjectKey?: string }> {
    const previous = await this.db
      .select({ avatarId: users.avatarId, objectKey: attachments.objectKey })
      .from(users)
      .leftJoin(
        attachments,
        and(eq(attachments.id, users.avatarId), eq(attachments.userId, userId)),
      )
      .where(and(eq(users.id, userId), this.authorized(userId)))
      .get();
    const validVault = sql`exists (select 1 from vaults v where v.id = ${input.vaultId}
      and v.user_id = ${userId} and v.kind = 'notes' and v.deleted = 0
      and v.key_version = ${input.keyVersion})`;
    const [updated] = await this.db
      .batch([
        this.db
          .update(users)
          .set({ encryptedAvatar: input.encryptedAvatar, avatarId: input.avatarId })
          .where(and(eq(users.id, userId), this.authorized(userId), validVault)),
        this.db
          .insert(attachments)
          .select(sql`select ${input.avatarId}, ${userId}, ${input.vaultId},
            ${input.objectKey}, ${Date.now()} where changes() = 1`)
          .onConflictDoNothing(),
        chargeWrite(this.db, writeCost("file", userId, input.vaultId, input.bytes)),
        ...(previous?.avatarId && previous.avatarId !== input.avatarId
          ? [
              this.db
                .delete(attachments)
                .where(
                  and(
                    eq(attachments.id, previous.avatarId),
                    eq(attachments.userId, userId),
                    sql`exists (select 1 from users where id = ${userId} and avatar_id = ${input.avatarId})`,
                  ),
                ),
            ]
          : []),
      ])
      .catch(handleBudgetError);
    if (updated.meta.changes === 0) await this.assertAuthorized(userId);
    return {
      updated: updated.meta.changes === 1,
      previousObjectKey:
        updated.meta.changes === 1 && previous?.avatarId !== input.avatarId
          ? (previous?.objectKey ?? undefined)
          : undefined,
    };
  }
  async deleteAccountAvatar(userId: string): Promise<{ previousObjectKey?: string }> {
    const previous = await this.db
      .select({ avatarId: users.avatarId, objectKey: attachments.objectKey })
      .from(users)
      .leftJoin(
        attachments,
        and(eq(attachments.id, users.avatarId), eq(attachments.userId, userId)),
      )
      .where(and(eq(users.id, userId), this.authorized(userId)))
      .get();
    const [updated] = await this.db.batch([
      this.db
        .update(users)
        .set({ encryptedAvatar: null, avatarId: null })
        .where(and(eq(users.id, userId), this.authorized(userId))),
      ...(previous?.avatarId
        ? [
            this.db
              .delete(attachments)
              .where(
                and(
                  eq(attachments.id, previous.avatarId),
                  eq(attachments.userId, userId),
                  sql`changes() = 1`,
                ),
              ),
          ]
        : []),
    ]);
    if (updated.meta.changes === 0) await this.assertAuthorized(userId);
    return {
      previousObjectKey:
        updated.meta.changes === 1 ? (previous?.objectKey ?? undefined) : undefined,
    };
  }
  accountAvatarAttachment(userId: string, avatarId: string) {
    return this.db
      .select({ objectKey: attachments.objectKey, vaultId: attachments.vaultId })
      .from(users)
      .innerJoin(attachments, eq(attachments.id, users.avatarId))
      .where(
        and(
          eq(users.id, userId),
          eq(users.avatarId, avatarId),
          eq(attachments.userId, userId),
          this.authorized(userId),
        ),
      )
      .get();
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
    return result.meta.changes > 0;
  }
  async addUnlockPasskey(
    userId: string,
    credential: Credential,
    bundle: KeyBundle,
    baseVersion: number,
  ) {
    const access = bundle.passkeyAccess;
    const credentialsJson = JSON.stringify(access?.credentials ?? []);
    // D1 counts notification trigger writes too. The insert can match at most one credential.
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
            ownedVaultsCondition(userId, bundle),
          ),
        ),
      this.db.insert(passkeys)
        .select(sql`select ${credential.id}, ${userId}, ${credential.publicKey},
        ${credential.counter}, ${JSON.stringify(credential.transports)}, ${Date.now()},
        ${credential.name ?? ""}, ${credential.deviceType ?? null},
        ${Number(credential.backedUp ?? false)}, null where changes() = 1`),
    ]);
    if (inserted.meta.changes === 0) await this.assertAuthorized(userId);
    return inserted.meta.changes > 0;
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
    return removed.meta.changes > 0;
  }
}
