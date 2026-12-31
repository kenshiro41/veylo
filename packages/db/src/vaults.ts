import { type D1Database } from "@cloudflare/workers-types";
import { type SQL, and, desc, eq, exists, getTableColumns, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { type Envelope, requireValue, type Workspace, type WorkspaceRole } from "@veylo/shared";
import { readableAttachment, attachmentForUpload } from "./attachment-queries";
import { sessionCondition, vaultAccessCondition, workspaceRotationReady } from "./authorization";
import {
  users,
  vaults,
  keyHistorySegments,
  attachments,
  shares,
  workspaces,
  workspaceMembers,
  workspaceMemberProfiles,
  workspaceInvitations,
} from "./schema";
import {
  currentWorkspaceWrappingKey,
  keyHistoryPage,
  stopWorkspaceSharing,
  workspaceHistoryScope,
} from "./workspace-key-history";
import {
  listSharedWorkspacesWithProfiles,
  listWorkspaceMembersWithProfiles,
  removeOrphanedProfileAttachmentRows,
  type UpsertWorkspaceProfileInput,
  upsertWorkspaceMemberProfileRow,
  workspaceMemberAvatarAttachmentRow,
  workspaceProfileAvatarKeyRows,
} from "./workspace-profiles";
import { chargeWrite, handleBudgetError, checkUpload, writeCost } from "./write-budget";

export class D1VaultRepository {
  protected db;
  constructor(
    binding: D1Database,
    protected sessionId?: string,
    private recentFor?: number,
  ) {
    this.db = drizzle(binding, { casing: "snake_case" });
  }
  protected authorized(userId: string | SQL) {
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
  private vaultScope(userId: string, id: string) {
    return and(eq(vaults.id, id), vaultAccessCondition(sql`${vaults.userId}`, id, userId));
  }
  vault(userId: string, id: string) {
    return this.db
      .select({
        ...getTableColumns(vaults),
        writable: vaultAccessCondition(sql`${vaults.userId}`, id, userId, true).mapWith(Boolean),
      })
      .from(vaults)
      .where(this.vaultScope(userId, id))
      .get();
  }
  async personalKeyHistory(userId: string, vaultId: string, atOrBelow: number) {
    if (!this.sessionId) return [];
    return keyHistoryPage(
      this.db,
      atOrBelow,
      sql`${keyHistorySegments.vaultId} = ${vaultId} and ${this.authorized(userId)}
        and exists (select 1 from vaults where id = ${vaultId} and user_id = ${userId}
          and kind in ('notes', 'passwords') and deleted = 0)`,
    );
  }
  async workspaceKeyHistory(userId: string, workspaceId: string, atOrBelow: number) {
    if (!this.sessionId) return [];
    return keyHistoryPage(
      this.db,
      atOrBelow,
      workspaceHistoryScope(userId, workspaceId, this.authorized(userId)),
    );
  }
  roomMutationVault(sessionId: string, userId: string, vaultId: string) {
    return this.db
      .select({
        approved: sql<number>`${sessionCondition(sessionId, userId)}`,
        vault: getTableColumns(vaults),
      })
      .from(sql`(select 1)`)
      .leftJoin(vaults, this.vaultScope(userId, vaultId))
      .get();
  }
  protected roomSessionCondition(sessionId: string, userId: string, workspaceId?: string) {
    return and(
      sessionCondition(sessionId, userId),
      workspaceId ? exists(this.workspaceOwner(userId, workspaceId)) : undefined,
    );
  }
  workspaceOwner(userId: string, workspaceId: string) {
    return this.db
      .select({ ownerId: vaults.userId })
      .from(vaults)
      .where(
        and(
          this.vaultScope(userId, workspaceId),
          eq(vaults.kind, "workspace"),
          eq(vaults.deleted, false),
        ),
      );
  }
  async approvedRoomMembership(sessionId: string, userId: string, workspaceId: string) {
    const row = await this.db
      .select({ id: workspaceMembers.id })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, userId),
          this.roomSessionCondition(sessionId, userId, workspaceId),
        ),
      )
      .get();
    return row?.id;
  }
  async approvedRoomSession(sessionId: string, userId: string, workspaceId?: string) {
    const condition = this.roomSessionCondition(sessionId, userId, workspaceId);
    const row = await this.db.get<{ approved: number }>(sql`select ${condition} as approved`);
    return row.approved === 1;
  }
  roomAccount(sessionId: string, userId: string, workspaceId?: string) {
    return this.db
      .select({
        bundle: users.bundle,
        bundleVersion: users.bundleVersion,
        ownerId: workspaceId
          ? sql<string>`(select user_id from vaults where id = ${workspaceId})`
          : users.id,
      })
      .from(users)
      .where(and(eq(users.id, userId), this.roomSessionCondition(sessionId, userId, workspaceId)))
      .get();
  }
  checkAttachmentBudget(actorId: string, vaultId: string, bytes: number) {
    return checkUpload(this.db, writeCost("file", actorId, vaultId, bytes));
  }
  async addAttachment(
    input: typeof attachments.$inferInsert,
    keyVersion = 1,
    actorId = input.userId,
    bytes = 0,
  ) {
    const insert = this.db
      .insert(attachments)
      .select(sql`select ${input.id}, ${input.userId}, ${input.vaultId},
      ${input.objectKey}, ${input.createdAt} from vaults v where v.id = ${input.vaultId}
      and v.user_id = ${input.userId} and v.deleted = 0 and v.key_version = ${keyVersion}
      and not exists (select 1 from attachment_retirements r where r.id = ${input.id})
      and ${vaultAccessCondition(sql`v.user_id`, sql`v.id`, actorId, true)} and ${this.authorized(actorId)}`)
      .onConflictDoNothing();
    const [stored] = await this.db
      .batch([insert, chargeWrite(this.db, writeCost("file", actorId, input.vaultId, bytes))])
      .catch(handleBudgetError);
    return stored;
  }
  readableAttachment(userId: string, id: string) {
    return readableAttachment(this.db, userId, id, this.authorized(userId));
  }
  attachmentForUpload(userId: string, id: string) {
    return attachmentForUpload(this.db, id, this.authorized(userId));
  }
  attachment(id: string) {
    return this.db.select().from(attachments).where(eq(attachments.id, id)).get();
  }
  async createShare(input: typeof shares.$inferInsert) {
    const actorId = input.userId;
    const serialized = JSON.stringify(requireValue(input.envelope));
    const insert = this.db
      .insert(shares)
      .select(sql`select
      ${input.id}, ${input.userId}, ${input.vaultId}, ${input.pageId}, ${serialized}, ${input.createdAt}, ${input.expiresAt ?? null}
      where exists (select 1 from vaults v where v.id=${input.vaultId} and v.user_id=${actorId} and v.kind='notes' and v.deleted=0)
      and ${this.authorized(actorId)}
      and (select count(*) from shares s where s.user_id=${actorId} and s.envelope is not null and (s.expires_at is null or s.expires_at > ${input.createdAt})) < 100`)
      .onConflictDoNothing();
    const [result] = await this.db
      .batch([
        insert,
        chargeWrite(this.db, writeCost("event", actorId, input.vaultId, serialized.length)),
      ])
      .catch(handleBudgetError);
    return result.meta.changes > 0;
  }
  listShares(userId: string, vaultId: string, pageId?: string) {
    return this.db
      .select({
        id: shares.id,
        pageId: shares.pageId,
        createdAt: shares.createdAt,
        expiresAt: shares.expiresAt,
      })
      .from(shares)
      .where(
        and(
          eq(shares.userId, userId),
          eq(shares.vaultId, vaultId),
          pageId === undefined ? undefined : eq(shares.pageId, pageId),
          this.authorized(userId),
          sql`${shares.envelope} is not null`,
          sql`(${shares.expiresAt} is null or ${shares.expiresAt} > ${Date.now()})`,
        ),
      )
      .orderBy(desc(shares.createdAt));
  }
  share(id: string) {
    return this.db.select().from(shares).where(eq(shares.id, id)).get();
  }
  async deleteShare(id: string, userId: string) {
    const result = await this.db
      .update(shares)
      .set({ envelope: null })
      .where(
        and(
          eq(shares.id, id),
          sql`${shares.envelope} is not null`,
          eq(shares.userId, userId),
          this.authorized(userId),
        ),
      );
    return result.meta.changes > 0;
  }
  async listWorkspaces(
    userId: string,
    account?: Pick<typeof users.$inferSelect, "bundle">,
  ): Promise<Workspace[]> {
    const personal = requireValue(
      requireValue(account ?? (await this.account(userId))).bundle.vaults.find(
        (v) => v.kind === "notes",
      ),
    );
    const metadata = await this.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, personal.id))
      .get();
    const shared = await listSharedWorkspacesWithProfiles(this.db, userId, this.authorized(userId));
    // An empty shared list revokes cached memberships. Rule out a rotated session first.
    if (!shared.length && this.sessionId) await this.assertAuthorized(userId);
    return [{ id: personal.id, ownerId: userId, metadata: metadata?.metadata ?? null }, ...shared];
  }
  async createWorkspace(userId: string, workspace: Workspace) {
    const access = requireValue(workspace.access);
    // changes() chains each insert to the previous insert in this atomic D1 batch.
    const result = await this.db.batch([
      this.db
        .insert(vaults)
        .select(sql`select ${workspace.id}, ${userId}, 'workspace', 1, 1,
        ${Date.now()}, 0 where ${this.authorized(userId)}
        and ${currentWorkspaceWrappingKey(userId, access)}`)
        .onConflictDoNothing(),
      this.db.insert(workspaces).select(sql`select ${workspace.id}, ${userId},
        ${JSON.stringify(workspace.metadata)}, 0, null, null, null where changes() = 1`),
      this.db.insert(workspaceMembers).select(sql`select ${crypto.randomUUID()}, ${workspace.id},
        ${userId}, ${JSON.stringify(workspace.access)}, 'editor', 1 where changes() = 1`),
    ]);
    if (result[0].meta.changes === 0) await this.assertAuthorized(userId);
    return result[0].meta.changes === 1;
  }
  protected ownedWorkspace(userId: string, id: string) {
    return exists(
      this.db
        .select({ id: vaults.id })
        .from(vaults)
        .where(
          and(
            eq(vaults.id, id),
            eq(vaults.userId, userId),
            eq(vaults.kind, "workspace"),
            eq(vaults.deleted, false),
          ),
        ),
    );
  }
  listWorkspaceMembers(userId: string, id: string) {
    return listWorkspaceMembersWithProfiles(this.db, userId, id, this.authorized(userId));
  }
  upsertWorkspaceMemberProfile(
    userId: string,
    workspaceId: string,
    input: UpsertWorkspaceProfileInput,
  ) {
    return upsertWorkspaceMemberProfileRow(this.db, {
      userId,
      workspaceId,
      authorized: this.authorized(userId),
      assertAuthorized: () => this.assertAuthorized(userId),
      input,
    });
  }
  workspaceMemberAvatarAttachment(
    actorId: string,
    workspaceId: string,
    targetUserId: string,
    avatarId: string,
  ) {
    return workspaceMemberAvatarAttachmentRow(this.db, {
      actorId,
      workspaceId,
      targetUserId,
      avatarId,
      authorized: this.authorized(actorId),
    });
  }
  workspaceProfileAvatarKeys(workspaceId: string, userId?: string) {
    return workspaceProfileAvatarKeyRows(this.db, workspaceId, userId);
  }
  removeOrphanedProfileAttachments(workspaceId: string, attachmentIds: string[]) {
    return removeOrphanedProfileAttachmentRows(this.db, workspaceId, attachmentIds);
  }
  async changeWorkspaceRole(userId: string, id: string, memberId: string, role: WorkspaceRole) {
    const result = await this.db
      .update(workspaceMembers)
      .set({ role })
      .where(
        and(
          eq(workspaceMembers.id, memberId),
          eq(workspaceMembers.workspaceId, id),
          ne(workspaceMembers.userId, userId),
          this.ownedWorkspace(userId, id),
          this.authorized(userId),
          sql`exists (select 1 from workspaces w where w.id = ${id}
            and w.last_rotation_checkpoint is null)`,
        ),
      )
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result.meta.changes === 1;
  }
  async leaveWorkspace(userId: string, id: string, memberId: string) {
    const result = await this.db.batch([
      this.db.delete(workspaceMembers).where(
        and(
          eq(workspaceMembers.id, memberId),
          eq(workspaceMembers.workspaceId, id),
          eq(workspaceMembers.userId, userId),
          this.authorized(userId),
          sql`exists (select 1 from vaults v where v.id = ${id} and v.kind = 'workspace'
            and v.deleted = 0 and v.user_id <> ${userId})`,
        ),
      ),
      this.db
        .update(workspaces)
        .set({ rotationPending: true })
        .where(and(eq(workspaces.id, id), sql`changes() = 1`)),
      this.db
        .delete(workspaceInvitations)
        .where(and(eq(workspaceInvitations.workspaceId, id), sql`changes() = 1`)),
      this.db.delete(workspaceMemberProfiles).where(
        and(
          eq(workspaceMemberProfiles.workspaceId, id),
          eq(workspaceMemberProfiles.userId, userId),
          sql`not exists (select 1 from workspace_members m
              where m.workspace_id = ${id} and m.user_id = ${userId})`,
        ),
      ),
    ]);
    if (result[0].meta.changes === 0) await this.assertAuthorized(userId);
    // D1 metadata can include grants deleted by the membership trigger.
    return result[0].meta.changes > 0;
  }
  async renameWorkspace(
    userId: string,
    id: string,
    input: { metadata: Envelope; keyVersion: number },
  ) {
    const { metadata, keyVersion } = input;
    const result = await this.db
      .insert(workspaces)
      .select(sql`select ${id}, ${userId}, ${JSON.stringify(metadata)}, 0, null, null, null
        from vaults where id = ${id} and user_id = ${userId} and deleted = 0
        and kind in ('notes', 'workspace') and key_version = ${keyVersion}
        and ${this.authorized(userId)} and ${workspaceRotationReady(id)}`)
      .onConflictDoUpdate({
        target: workspaces.id,
        set: { metadata },
        setWhere: eq(workspaces.ownerId, userId),
      })
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result.meta.changes === 1;
  }
  async stopSharing(userId: string, workspace: Workspace, baseVersion: number) {
    const stopped = await stopWorkspaceSharing(this.db, workspace, {
      userId,
      baseVersion,
      authorized: this.authorized(userId),
    });
    if (!stopped) await this.assertAuthorized(userId);
    return stopped;
  }
}
