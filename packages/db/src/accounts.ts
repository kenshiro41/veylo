import type { D1Database } from "@cloudflare/workers-types";
import { and, eq, gt, lte, or, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { sessionCondition } from "./authorization";
import type { KeyBundle, Workspace, Envelope } from "@veylo/shared";
import {
  users,
  devices,
  sessions,
  passkeys,
  challenges,
  vaultKeys,
  vaults,
  attachments,
  workspaces,
  workspaceMembers,
  workspaceInvitations,
} from "./schema";

export type ChallengePurpose = "register" | "login" | "reauth";
function canChangeDevice(status: string, action: "approve" | "revoke") {
  return status !== "revoked" && (action !== "approve" || status === "pending");
}
export class D1AccountRepository {
  private db;
  constructor(
    binding: D1Database,
    private sessionId?: string,
    private recentFor?: number,
  ) {
    this.db = drizzle(binding, { casing: "snake_case" });
  }
  private authorized(userId: string | SQL) {
    return sessionCondition(this.sessionId, userId, this.recentFor);
  }
  async assertAuthorized(userId: string) {
    const row = await this.db.get<{ active: number; recent: number }>(sql`select
      ${sessionCondition(this.sessionId, userId)} as active, ${this.authorized(userId)} as recent`);
    if (!row.active) throw new Error("SESSION_EXPIRED");
    if (!row.recent) throw new Error("REAUTH_REQUIRED");
  }
  account(userId: string) {
    return this.db.select().from(users).where(eq(users.id, userId)).get();
  }
  passkey(id: string) {
    return this.db.select().from(passkeys).where(eq(passkeys.id, id)).get();
  }
  session(hash: string) {
    return this.db
      .select({ session: sessions, device: devices })
      .from(sessions)
      .innerJoin(devices, eq(sessions.deviceId, devices.id))
      .where(and(eq(sessions.id, hash), gt(sessions.expiresAt, Date.now())))
      .get();
  }
  approvedSessions(userId: string) {
    return this.db
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(devices, eq(sessions.deviceId, devices.id))
      .where(
        and(
          eq(sessions.userId, userId),
          gt(sessions.expiresAt, Date.now()),
          eq(devices.status, "approved"),
        ),
      );
  }
  async addChallenge(input: typeof challenges.$inferInsert) {
    const result = await this.db
      .insert(challenges)
      .select(sql`select
      ${input.id}, ${input.challenge}, ${input.purpose}, ${input.userId ?? null},
      ${input.sessionId ?? null}, ${input.deviceId}, ${input.expiresAt}
      where ${this.authorized(input.userId ?? "")}`)
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(input.userId ?? "");
    return result;
  }
  consumeChallenge(hash: string, purpose: ChallengePurpose) {
    return this.db
      .delete(challenges)
      .where(
        and(
          eq(challenges.id, hash),
          eq(challenges.purpose, purpose),
          gt(challenges.expiresAt, Date.now()),
        ),
      )
      .returning()
      .get();
  }
  async register(input: {
    bundle: KeyBundle;
    deviceId: string;
    deviceHash: string;
    name: string;
    sessionHash: string;
    expiresAt: number;
    credential: { id: string; publicKey: string; counter: number; transports: string[] };
  }) {
    const { bundle, credential } = input;
    const now = Date.now();
    const keys = bundle.vaults.flatMap((v) =>
      [...v.previous, v].map((k) => ({
        id: `${v.id}:${k.keyVersion}`,
        vaultId: v.id,
        keyVersion: k.keyVersion,
        master: k.master,
        recovery: k.recovery,
        updatedAt: now,
      })),
    );
    // D1 allows at most 100 bound parameters per statement; keep the batch atomic.
    const keyInserts = [];
    for (let offset = 0; offset < keys.length; offset += 10)
      keyInserts.push(this.db.insert(vaultKeys).values(keys.slice(offset, offset + 10)));
    await this.db.batch([
      this.db.insert(users).values({ id: bundle.id, bundle, createdAt: now }),
      this.db.insert(devices).values({
        id: input.deviceId,
        userId: bundle.id,
        tokenHash: input.deviceHash,
        name: input.name,
        status: "approved",
        createdAt: now,
        lastSeenAt: now,
      }),
      this.db.insert(passkeys).values({ ...credential, userId: bundle.id, createdAt: now }),
      this.db.insert(sessions).values({
        id: input.sessionHash,
        userId: bundle.id,
        deviceId: input.deviceId,
        expiresAt: input.expiresAt,
        reauthAt: now,
        createdAt: now,
      }),
      this.db.insert(vaults).values(
        bundle.vaults.map((v) => ({
          id: v.id,
          userId: bundle.id,
          kind: v.kind,
          keyVersion: v.keyVersion,
          updatedAt: now,
        })),
      ),
      ...keyInserts,
    ]);
  }
  advanceCounter(id: string, old: number, next: number) {
    return this.db
      .update(passkeys)
      .set({ counter: next })
      .where(
        and(
          eq(passkeys.id, id),
          eq(passkeys.counter, old),
          this.authorized(sql`${passkeys.userId}`),
        ),
      )
      .returning()
      .get();
  }
  async reauthenticate(hash: string) {
    const result = await this.db
      .update(sessions)
      .set({ reauthAt: Date.now() })
      .where(
        and(
          eq(sessions.id, hash),
          sql`exists (select 1 from devices d
        where d.id = sessions.device_id and d.user_id = sessions.user_id and d.status = 'approved')`,
          sql`${sessions.expiresAt} > cast(unixepoch('subsec') * 1000 as integer)`,
        ),
      )
      .run();
    if (result.meta.changes === 0) throw new Error("SESSION_EXPIRED");
    return result;
  }
  deviceByToken(userId: string, hash: string) {
    return this.db
      .select()
      .from(devices)
      .where(and(eq(devices.userId, userId), eq(devices.tokenHash, hash)))
      .get();
  }
  addDevice(input: typeof devices.$inferInsert) {
    return this.db.insert(devices).values(input).returning().get();
  }
  updateDeviceName(userId: string, deviceId: string, name: string) {
    return this.db
      .update(devices)
      .set({ name })
      .where(
        and(
          eq(devices.userId, userId),
          eq(devices.id, deviceId),
          // Pending devices may refresh their display name, but a lost session cannot.
          this.sessionId === undefined
            ? undefined
            : sql`exists (select 1 from sessions s
          where s.id = ${this.sessionId} and s.user_id = ${userId} and s.device_id = ${deviceId}
          and s.expires_at > cast(unixepoch('subsec') * 1000 as integer)
          and ${devices.status} <> 'revoked')`,
        ),
      )
      .run();
  }
  removeSession(hash: string) {
    return this.db.delete(sessions).where(eq(sessions.id, hash)).run();
  }
  async removeSessions(userId: string) {
    const result = await this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), this.authorized(userId)))
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result;
  }
  removeExpiredAuthData() {
    const now = Date.now();
    return this.db.batch([
      this.db.delete(challenges).where(lte(challenges.expiresAt, now)),
      this.db.delete(sessions).where(lte(sessions.expiresAt, now)),
      this.db.delete(workspaceInvitations).where(lte(workspaceInvitations.expiresAt, now)),
    ]);
  }
  async startSession(input: typeof sessions.$inferInsert) {
    await this.db.batch([
      this.db.update(devices).set({ lastSeenAt: Date.now() }).where(eq(devices.id, input.deviceId)),
      this.db.insert(sessions).values(input),
    ]);
  }
  async updateKeys(userId: string, bundle: KeyBundle, baseVersion: number) {
    const result = await this.db
      .update(users)
      .set({ bundle, bundleVersion: baseVersion + 1 })
      .where(
        and(eq(users.id, userId), eq(users.bundleVersion, baseVersion), this.authorized(userId)),
      )
      .returning()
      .get();
    if (!result) await this.assertAuthorized(userId);
    return result;
  }
  listDevices(userId: string) {
    return this.db
      .select({
        id: devices.id,
        name: devices.name,
        status: devices.status,
        createdAt: devices.createdAt,
        lastSeenAt: devices.lastSeenAt,
      })
      .from(devices)
      .where(eq(devices.userId, userId));
  }
  async changeDevice(userId: string, id: string, action: "approve" | "revoke") {
    const current = await this.db
      .select()
      .from(devices)
      .where(and(eq(devices.id, id), eq(devices.userId, userId)))
      .get();
    if (!current || !canChangeDevice(current.status, action)) return false;
    const revokingApproved = action === "revoke" && current.status === "approved";
    const changed = await this.db
      .update(devices)
      .set({ status: action === "approve" ? "approved" : "revoked" })
      .where(
        and(
          eq(devices.id, id),
          eq(devices.userId, userId),
          eq(devices.status, current.status),
          this.authorized(userId),
          // Check in the UPDATE so concurrent revocations cannot remove every approved device.
          revokingApproved
            ? sql`exists (select 1 from devices as other where other.user_id = ${userId}
                and other.id <> ${id} and other.status = 'approved')`
            : undefined,
        ),
      )
      .returning()
      .get();
    if (!changed) {
      await this.assertAuthorized(userId);
      if (revokingApproved) throw new Error("LAST_APPROVED_DEVICE");
      return false;
    }
    if (action === "revoke")
      await this.db
        .delete(sessions)
        .where(and(eq(sessions.deviceId, id), eq(sessions.userId, userId)));
    return true;
  }
  listSessions(userId: string) {
    return this.db
      .select({
        deviceId: sessions.deviceId,
        expiresAt: sessions.expiresAt,
        createdAt: sessions.createdAt,
      })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, Date.now())));
  }
  vault(userId: string, id: string) {
    return this.db
      .select()
      .from(vaults)
      .where(
        and(
          eq(vaults.id, id),
          or(
            eq(vaults.userId, userId),
            sql`exists (
        select 1 from workspace_members where workspace_id = ${id} and user_id = ${userId}
      )`,
          ),
        ),
      )
      .get();
  }
  addAttachment(input: typeof attachments.$inferInsert, keyVersion = 1, actorId = input.userId) {
    return this.db
      .insert(attachments)
      .select(sql`select ${input.id}, ${input.userId}, ${input.vaultId},
      ${input.objectKey}, ${input.createdAt} from vaults v where v.id = ${input.vaultId}
      and v.user_id = ${input.userId} and v.deleted = 0 and v.key_version = ${keyVersion}
      and (v.user_id = ${actorId} or exists (select 1 from workspace_members m
        where m.workspace_id = v.id and m.user_id = ${actorId})) and ${this.authorized(actorId)}`)
      .onConflictDoNothing()
      .run();
  }
  attachment(id: string) {
    return this.db.select().from(attachments).where(eq(attachments.id, id)).get();
  }
  async listWorkspaces(userId: string): Promise<Workspace[]> {
    const account = await this.account(userId);
    const personal = account!.bundle.vaults.find((v) => v.kind === "notes")!;
    const metadata = await this.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, personal.id))
      .get();
    const shared = await this.db
      .select({
        id: workspaces.id,
        ownerId: workspaces.ownerId,
        keyVersion: vaults.keyVersion,
        metadata: workspaces.metadata,
        access: workspaceMembers.access,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .innerJoin(vaults, eq(vaults.id, workspaces.id))
      .where(eq(workspaceMembers.userId, userId));
    return [{ id: personal.id, ownerId: userId, metadata: metadata?.metadata ?? null }, ...shared];
  }
  async createWorkspace(userId: string, workspace: Workspace) {
    // changes() chains each insert to the previous insert in this atomic D1 batch.
    const result = await this.db.batch([
      this.db.insert(vaults).select(sql`select ${workspace.id}, ${userId}, 'workspace', 1, 1,
        ${Date.now()}, 0 where ${this.authorized(userId)}`),
      this.db.insert(workspaces).select(sql`select ${workspace.id}, ${userId},
        ${JSON.stringify(workspace.metadata)} where changes() = 1`),
      this.db.insert(workspaceMembers).select(sql`select ${crypto.randomUUID()}, ${workspace.id},
        ${userId}, ${JSON.stringify(workspace.access)} where changes() = 1`),
    ]);
    if (result[0].meta.changes === 0) await this.assertAuthorized(userId);
  }
  async renameWorkspace(userId: string, id: string, metadata: Envelope) {
    const result = await this.db
      .insert(workspaces)
      .select(sql`select ${id}, ${userId}, ${JSON.stringify(metadata)}
        where ${this.authorized(userId)}`)
      .onConflictDoUpdate({
        target: workspaces.id,
        set: { metadata },
        where: eq(workspaces.ownerId, userId),
      })
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result;
  }
  async stopSharing(userId: string, workspace: Workspace, baseVersion: number) {
    const memberId = crypto.randomUUID();
    const access = JSON.stringify(workspace.access);
    const ownsCurrent = sql`exists (select 1 from vaults where id = ${workspace.id}
      and user_id = ${userId} and kind = 'workspace' and deleted = 0
      and key_version = ${baseVersion} and exists (select 1 from workspace_members
        where workspace_id = ${workspace.id} and user_id = ${userId}))`;
    const metadataMatches = sql`exists (select 1 from workspaces where id = ${workspace.id}
      and metadata = ${JSON.stringify(workspace.metadata)})`;
    // A fresh owner membership ID prevents identical retries from repeating cleanup after a failed CAS.
    const ownsNext = sql`exists (select 1 from workspace_members m inner join vaults v
      on v.id = m.workspace_id where m.workspace_id = ${workspace.id}
      and m.id = ${memberId} and m.user_id = ${userId} and m.access = ${access}
      and v.user_id = ${userId} and v.key_version = ${baseVersion + 1}) and ${metadataMatches}`;
    const changedOwner = sql`exists (select 1 from workspace_members where workspace_id = ${workspace.id}
      and id = ${memberId} and user_id = ${userId} and access = ${access})`;
    const result = await this.db.batch([
      this.db
        .update(workspaceMembers)
        .set({ id: memberId, access: workspace.access! })
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspace.id),
            eq(workspaceMembers.userId, userId),
            ownsCurrent,
            this.authorized(userId),
          ),
        ),
      this.db
        .update(workspaces)
        .set({ metadata: workspace.metadata })
        .where(and(eq(workspaces.id, workspace.id), changedOwner)),
      this.db
        .update(vaults)
        .set({ keyVersion: baseVersion + 1, updatedAt: Date.now() })
        .where(
          and(
            eq(vaults.id, workspace.id),
            ownsCurrent,
            sql`exists (select 1 from workspace_members where workspace_id = ${workspace.id}
          and id = ${memberId} and user_id = ${userId} and access = ${access})`,
          ),
        ),
      this.db
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspace.id),
            sql`${workspaceMembers.userId} <> ${userId}`,
            ownsNext,
          ),
        ),
      this.db
        .delete(workspaceInvitations)
        .where(and(eq(workspaceInvitations.workspaceId, workspace.id), ownsNext)),
    ]);
    if (result[0].meta.changes === 0) await this.assertAuthorized(userId);
    return result[0].meta.changes === 1;
  }
  async addInvitation(
    input: typeof workspaceInvitations.$inferInsert,
    keyVersion = 1,
    actorId?: string,
  ) {
    const result = await this.db
      .insert(workspaceInvitations)
      .select(sql`select ${input.id}, ${input.workspaceId},
      ${input.tokenHash}, ${JSON.stringify(input.encryptedKey)}, ${input.expiresAt}
      from vaults where id = ${input.workspaceId} and deleted = 0 and key_version = ${keyVersion}
      and ${this.authorized(actorId ?? "")} ${actorId === undefined ? sql`` : sql`and user_id = ${actorId}`}`)
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(actorId ?? "");
    return result;
  }
  invitation(id: string, hash: string) {
    return this.db
      .select({
        id: workspaces.id,
        ownerId: workspaces.ownerId,
        keyVersion: vaults.keyVersion,
        metadata: workspaces.metadata,
        encryptedKey: workspaceInvitations.encryptedKey,
        expiresAt: workspaceInvitations.expiresAt,
      })
      .from(workspaceInvitations)
      .innerJoin(workspaces, eq(workspaces.id, workspaceInvitations.workspaceId))
      .innerJoin(vaults, eq(vaults.id, workspaces.id))
      .where(
        and(
          eq(workspaceInvitations.id, id),
          eq(workspaceInvitations.tokenHash, hash),
          gt(workspaceInvitations.expiresAt, Date.now()),
        ),
      )
      .get();
  }
  async joinWorkspace(
    userId: string,
    id: string,
    hash: string,
    access: NonNullable<Workspace["access"]>,
  ) {
    const memberId = crypto.randomUUID();
    // The insert and token consumption are one D1 transaction, including concurrent joins.
    const result = await this.db.batch([
      this.db
        .insert(workspaceMembers)
        .select(sql`select ${memberId}, workspace_id, ${userId}, ${JSON.stringify(access)} from workspace_invitations
        where id = ${id} and token_hash = ${hash} and expires_at > ${Date.now()}
        and ${this.authorized(userId)}
        `)
        .onConflictDoNothing(),
      this.db.delete(workspaceInvitations).where(sql`id = ${id} and exists (
        select 1 from workspace_members where id = ${memberId}
      )`),
    ]);
    if (result[0].meta.changes === 0) await this.assertAuthorized(userId);
    return result[0].meta.changes === 1;
  }
  approvedWorkspaceSessions(workspaceId: string) {
    return this.db
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(devices, eq(sessions.deviceId, devices.id))
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.userId, sessions.userId),
          eq(workspaceMembers.workspaceId, workspaceId),
        ),
      )
      .where(and(gt(sessions.expiresAt, Date.now()), eq(devices.status, "approved")));
  }
}
