import { and, desc, eq, gt, sql } from "drizzle-orm";
import { type WorkspaceAccess } from "@veylo/shared";
import { workspaceRotationReady } from "./authorization";
import { D1PasskeyRepository } from "./passkey-accounts";
import {
  keyHistorySegments,
  vaults,
  workspaceInvitations,
  workspaceMembers,
  workspaces,
} from "./schema";
import {
  currentWorkspaceHistory,
  currentWorkspaceWrappingKey,
  databaseNow,
  invitationHistoryScope,
  type InvitationHistoryRequest,
  keyHistoryPage,
  workspaceHistoryMatches,
} from "./workspace-key-history";

export class D1WorkspaceInvitationRepository extends D1PasskeyRepository {
  async invitationKeyHistory(userId: string, input: InvitationHistoryRequest) {
    if (!this.sessionId) return [];
    return keyHistoryPage(
      this.db,
      input.atOrBelow,
      invitationHistoryScope(input, this.authorized(userId)),
    );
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
      and ${workspaceRotationReady(input.workspaceId)}
      and not exists (select 1 from workspaces w where w.id = ${input.workspaceId}
        and w.last_rotation_checkpoint is not null)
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
          eq(workspaces.rotationPending, false),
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
      membershipId,
      access,
      keyVersion,
      historyDigest,
    }: {
      membershipId?: string;
      access: WorkspaceAccess;
      keyVersion: number;
      historyDigest?: string;
    },
  ) {
    const memberId = membershipId ?? crypto.randomUUID(); // The insert and token consumption are one D1 transaction, including concurrent joins.
    if (access.membershipId && access.membershipId !== memberId) {
      await this.assertAuthorized(userId);
      return false;
    }
    const result = await this.db.batch([
      this.db
        .insert(workspaceMembers)
        .select(sql`select ${memberId}, workspace_id, ${userId}, ${JSON.stringify(access)}, role, ${keyVersion}
        from workspace_invitations
        where id = ${id} and token_hash = ${hash} and expires_at > ${databaseNow}
        and ${this.authorized(userId)}
        and ${currentWorkspaceWrappingKey(userId, access)}
        and ${workspaceHistoryMatches(sql`workspace_invitations.workspace_id`, keyVersion, historyDigest)}
        and ${workspaceRotationReady(sql`workspace_invitations.workspace_id`)}
        and exists (select 1 from vaults where id = workspace_invitations.workspace_id
          and kind = 'workspace' and deleted = 0 and key_version = ${keyVersion})
        `)
        .onConflictDoNothing(),
      this.db
        .delete(workspaceInvitations)
        .where(
          and(
            eq(workspaceInvitations.id, id),
            eq(workspaceInvitations.tokenHash, hash),
            sql`changes() = 1`,
          ),
        ),
    ]);
    if (result[0].meta.changes === 0) await this.assertAuthorized(userId);
    return result[0].meta.changes === 1;
  }
}
