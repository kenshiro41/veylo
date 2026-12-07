import { type D1Database } from "@cloudflare/workers-types";
import { type SQL, and, desc, eq, exists, getTableColumns, gt, ne, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import {
  type Workspace,
  type WorkspaceAccess,
  type WorkspaceRole,
  type Envelope,
  requireValue,
} from "@veylo/shared";
import { sessionCondition, sessionIdsCondition, vaultAccessCondition } from "./authorization";
import {
  users,
  devices,
  sessions,
  vaults,
  keyHistorySegments,
  attachments,
  workspaces,
  workspaceMembers,
  workspaceInvitations,
} from "./schema";
import {
  currentWorkspaceHistory,
  currentWorkspaceWrappingKey,
  databaseNow,
  invitationHistoryScope,
  type InvitationHistoryRequest,
  keyHistoryPage,
  stopWorkspaceSharing,
  workspaceHistoryMatches,
  workspaceHistoryScope,
} from "./workspace-key-history";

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
  async invitationKeyHistory(userId: string, input: InvitationHistoryRequest) {
    if (!this.sessionId) return [];
    return keyHistoryPage(
      this.db,
      input.atOrBelow,
      invitationHistoryScope(input, this.authorized(userId)),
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
  addAttachment(input: typeof attachments.$inferInsert, keyVersion = 1, actorId = input.userId) {
    return this.db
      .insert(attachments)
      .select(sql`select ${input.id}, ${input.userId}, ${input.vaultId},
      ${input.objectKey}, ${input.createdAt} from vaults v where v.id = ${input.vaultId}
      and v.user_id = ${input.userId} and v.deleted = 0 and v.key_version = ${keyVersion}
      and ${vaultAccessCondition(sql`v.user_id`, sql`v.id`, actorId, true)} and ${this.authorized(actorId)}`)
      .onConflictDoNothing()
      .run();
  }
  attachment(id: string) {
    return this.db.select().from(attachments).where(eq(attachments.id, id)).get();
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
    const shared = await this.db
      .select({
        id: workspaces.id,
        ownerId: workspaces.ownerId,
        keyVersion: vaults.keyVersion,
        metadata: workspaces.metadata,
        access: workspaceMembers.access,
        role: workspaceMembers.role,
        history: keyHistorySegments.segment,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .innerJoin(vaults, eq(vaults.id, workspaces.id))
      .leftJoin(keyHistorySegments, currentWorkspaceHistory)
      .where(
        and(
          eq(workspaceMembers.userId, userId),
          eq(vaults.deleted, false),
          this.authorized(userId),
        ),
      );
    return [
      { id: personal.id, ownerId: userId, metadata: metadata?.metadata ?? null },
      ...shared.map(({ history, ...workspace }) =>
        history ? { ...workspace, history } : workspace,
      ),
    ];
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
        ${JSON.stringify(workspace.metadata)} where changes() = 1`),
      this.db.insert(workspaceMembers).select(sql`select ${crypto.randomUUID()}, ${workspace.id},
        ${userId}, ${JSON.stringify(workspace.access)}, 'editor' where changes() = 1`),
    ]);
    if (result[0].meta.changes === 0) await this.assertAuthorized(userId);
    return result[0].meta.changes === 1;
  }
  private ownedWorkspace(userId: string, id: string) {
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
    return this.db
      .select({
        id: workspaceMembers.id,
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
      })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, id),
          ne(workspaceMembers.userId, userId),
          this.ownedWorkspace(userId, id),
          this.authorized(userId),
        ),
      );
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
        ),
      )
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result.meta.changes === 1;
  }
  async renameWorkspace(
    userId: string,
    id: string,
    input: { metadata: Envelope; keyVersion: number },
  ) {
    const { metadata, keyVersion } = input;
    const result = await this.db
      .insert(workspaces)
      .select(sql`select ${id}, ${userId}, ${JSON.stringify(metadata)}
        from vaults where id = ${id} and user_id = ${userId} and deleted = 0
        and kind in ('notes', 'workspace') and key_version = ${keyVersion}
        and ${this.authorized(userId)}`)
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
  async addInvitation(
    input: typeof workspaceInvitations.$inferInsert,
    keyVersion = 1,
    actorId?: string,
    historyDigest?: string,
  ) {
    const result = await this.db
      .insert(workspaceInvitations)
      .select(sql`select ${input.id}, ${input.workspaceId},
      ${input.tokenHash}, ${JSON.stringify(input.encryptedKey)}, ${input.expiresAt}, ${input.role ?? "editor"}
      from vaults where id = ${input.workspaceId} and kind = 'workspace'
      and deleted = 0 and key_version = ${keyVersion}
      and ${workspaceHistoryMatches(input.workspaceId, keyVersion, historyDigest)}
      and ${this.authorized(actorId ?? "")} ${actorId === undefined ? sql`` : sql`and user_id = ${actorId}`}`)
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(actorId ?? "");
    return result;
  }
  listWorkspaceInvitations(userId: string, workspaceId: string) {
    return this.db
      .select({
        id: workspaceInvitations.id,
        role: workspaceInvitations.role,
        expiresAt: workspaceInvitations.expiresAt,
      })
      .from(workspaceInvitations)
      .where(
        and(
          eq(workspaceInvitations.workspaceId, workspaceId),
          gt(workspaceInvitations.expiresAt, databaseNow),
          this.ownedWorkspace(userId, workspaceId),
          this.authorized(userId),
        ),
      )
      .orderBy(desc(workspaceInvitations.expiresAt), workspaceInvitations.id);
  }
  async cancelWorkspaceInvitation(userId: string, workspaceId: string, id: string) {
    const result = await this.db
      .delete(workspaceInvitations)
      .where(
        and(
          eq(workspaceInvitations.id, id),
          eq(workspaceInvitations.workspaceId, workspaceId),
          this.ownedWorkspace(userId, workspaceId),
          this.authorized(userId),
        ),
      )
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
  }
  async invitation(id: string, hash: string, userId?: string) {
    if (this.sessionId && userId === undefined) return;
    const invitation = await this.db
      .select({
        id: workspaces.id,
        ownerId: workspaces.ownerId,
        keyVersion: vaults.keyVersion,
        metadata: workspaces.metadata,
        encryptedKey: workspaceInvitations.encryptedKey,
        expiresAt: workspaceInvitations.expiresAt,
        role: workspaceInvitations.role,
        history: keyHistorySegments.segment,
      })
      .from(workspaceInvitations)
      .innerJoin(workspaces, eq(workspaces.id, workspaceInvitations.workspaceId))
      .innerJoin(vaults, eq(vaults.id, workspaces.id))
      .leftJoin(keyHistorySegments, currentWorkspaceHistory)
      .where(
        and(
          eq(workspaceInvitations.id, id),
          eq(workspaceInvitations.tokenHash, hash),
          sql`${workspaceInvitations.expiresAt} > ${databaseNow}`,
          eq(vaults.kind, "workspace"),
          eq(vaults.deleted, false),
          userId === undefined ? undefined : this.authorized(userId),
        ),
      )
      .get();
    if (!invitation) return;
    const { history, ...preview } = invitation;
    return history ? { ...preview, history } : preview;
  }
  async joinWorkspace(
    userId: string,
    id: string,
    hash: string,
    {
      access,
      keyVersion,
      historyDigest,
    }: {
      access: WorkspaceAccess;
      keyVersion: number;
      historyDigest?: string;
    },
  ) {
    const memberId = crypto.randomUUID(); // The insert and token consumption are one D1 transaction, including concurrent joins.
    const result = await this.db.batch([
      this.db
        .insert(workspaceMembers)
        .select(sql`select ${memberId}, workspace_id, ${userId}, ${JSON.stringify(access)}, role from workspace_invitations
        where id = ${id} and token_hash = ${hash} and expires_at > ${databaseNow}
        and ${this.authorized(userId)}
        and ${currentWorkspaceWrappingKey(userId, access)}
        and ${workspaceHistoryMatches(sql`workspace_invitations.workspace_id`, keyVersion, historyDigest)}
        and exists (select 1 from vaults where id = workspace_invitations.workspace_id
          and kind = 'workspace' and deleted = 0 and key_version = ${keyVersion})
        `)
        .onConflictDoNothing(),
      this.db.delete(workspaceInvitations).where(sql`id = ${id} and exists (
        select 1 from workspace_members where id = ${memberId}
      )`),
    ]);
    if (result[0].meta.changes === 0) await this.assertAuthorized(userId);
    return result[0].meta.changes === 1;
  }
  approvedWorkspaceSessions(workspaceId: string, sessionIds?: string[]) {
    return this.db
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(
        devices,
        and(eq(sessions.deviceId, devices.id), eq(sessions.userId, devices.userId)),
      )
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.userId, sessions.userId),
          eq(workspaceMembers.workspaceId, workspaceId),
        ),
      )
      .where(
        and(
          gt(sessions.expiresAt, Date.now()),
          eq(devices.status, "approved"),
          sessionIds && sessionIdsCondition(sessionIds),
        ),
      );
  }
}
