import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { type OobApprovalCommit, type OobApprovalRegistration } from "@veylo/shared";
import { deviceApprovalRequests, deviceKeyGrants, devices, users } from "./schema";
import { D1VaultRepository } from "./vaults";

type TargetSession = { userId: string; deviceId: string; id: string };

const now = sql`cast(unixepoch('subsec') * 1000 as integer)`;

function liveTarget(session: TargetSession) {
  return sql`exists (select 1 from sessions s inner join devices d
    on d.id = s.device_id and d.user_id = s.user_id
    where s.id = ${session.id} and s.user_id = ${session.userId}
      and s.device_id = ${session.deviceId} and s.expires_at > ${now}
      and d.status in ('pending', 'approved'))`;
}

function previousRequestGuard(session: TargetSession, id: string | null) {
  const match = sql`select 1 from device_approval_requests r
    where r.target_device_id = ${session.deviceId} and r.user_id = ${session.userId}`;
  return id === null ? sql`not exists (${match})` : sql`exists (${match} and r.request_id = ${id})`;
}

export function approvalRequestGuard(
  userId: string,
  targetId: string,
  input: {
    approverDeviceId: string;
    targetKeyFingerprint: string;
    oob?: OobApprovalCommit;
  },
) {
  const scope = sql`r.target_device_id = ${targetId} and r.user_id = ${userId}`;
  if (!input.oob) return sql`not exists (select 1 from device_approval_requests r where ${scope})`;
  return sql`exists (select 1 from device_approval_requests r
    inner join sessions s on s.id = r.session_id
    inner join users u on u.id = r.user_id
    inner join devices a on a.id = ${input.approverDeviceId}
    where ${scope} and r.request_id = ${input.oob.requestId} and r.receipt is null
      and r.expires_at > ${now} and s.user_id = r.user_id
      and s.device_id = r.target_device_id and s.expires_at > ${now}
      and u.bundle_version = ${input.oob.bundleVersion}
      and a.user_id = r.user_id and a.encrypt_public_key = ${input.oob.approverEncryptPublicKey}
      and json_extract(r.request, '$.targetFingerprint') = ${input.targetKeyFingerprint}
      and r.previous_grant_id is (select g.id from device_key_grants g
        where g.target_device_id = r.target_device_id and g.user_id = r.user_id))`;
}

export class D1ApprovalRequestRepository extends D1VaultRepository {
  async currentApprovalRequestId(session: TargetSession) {
    const row = await this.db
      .select({ requestId: deviceApprovalRequests.requestId })
      .from(deviceApprovalRequests)
      .where(
        and(
          eq(deviceApprovalRequests.userId, session.userId),
          eq(deviceApprovalRequests.targetDeviceId, session.deviceId),
          liveTarget(session),
        ),
      )
      .get();
    return row?.requestId ?? null;
  }

  async registerApprovalRequest(session: TargetSession, input: OobApprovalRegistration) {
    const { request, requestMac, previousRequestId } = input;
    if (
      request.userId !== session.userId ||
      request.targetDeviceId !== session.deviceId ||
      previousRequestId === request.requestId
    )
      return false;
    const row = {
      targetDeviceId: session.deviceId,
      userId: session.userId,
      sessionId: session.id,
      requestId: request.requestId,
      request,
      requestMac,
      expiresAt: request.expiresAt,
      receipt: null,
    };
    const oldGrant = sql`(select id from device_key_grants
      where target_device_id = ${session.deviceId} and user_id = ${session.userId})`;
    const result = await this.db
      .insert(deviceApprovalRequests)
      .select(sql`select ${row.targetDeviceId}, ${row.userId}, ${row.sessionId}, ${row.requestId},
        ${JSON.stringify(request)}, ${requestMac}, ${row.expiresAt}, ${oldGrant}, null
        where ${liveTarget(session)} and ${previousRequestGuard(session, previousRequestId)}
          and ${request.issuedAt} <= ${now} and ${request.expiresAt} > ${now}
          and exists (select 1 from devices d where d.id = ${session.deviceId}
            and d.user_id = ${session.userId} and d.sign_public_key = ${request.targetSignPublicKey}
            and d.encrypt_public_key = ${request.targetEncryptPublicKey}
            and d.key_fingerprint = ${request.targetFingerprint})`)
      .onConflictDoUpdate({
        target: deviceApprovalRequests.targetDeviceId,
        set: { ...row, previousGrantId: oldGrant },
        setWhere: and(
          eq(deviceApprovalRequests.userId, session.userId),
          previousRequestId === null
            ? sql`0`
            : eq(deviceApprovalRequests.requestId, previousRequestId),
        ),
      })
      .run();
    return result.meta.changes === 1;
  }

  async cancelApprovalRequest(session: TargetSession, requestId: string) {
    const result = await this.db
      .delete(deviceApprovalRequests)
      .where(
        and(
          eq(deviceApprovalRequests.targetDeviceId, session.deviceId),
          eq(deviceApprovalRequests.userId, session.userId),
          eq(deviceApprovalRequests.requestId, requestId),
          liveTarget(session),
        ),
      )
      .run();
    return result.meta.changes === 1;
  }

  approvalRequest(userId: string, requestId: string) {
    return this.db
      .select({
        request: deviceApprovalRequests.request,
        requestMac: deviceApprovalRequests.requestMac,
        approved: sql<boolean>`${devices.status} = 'approved'`.mapWith(Boolean),
      })
      .from(deviceApprovalRequests)
      .innerJoin(devices, eq(devices.id, deviceApprovalRequests.targetDeviceId))
      .where(
        and(
          eq(deviceApprovalRequests.userId, userId),
          eq(devices.userId, userId),
          eq(deviceApprovalRequests.requestId, requestId),
          gt(deviceApprovalRequests.expiresAt, now),
          isNull(deviceApprovalRequests.receipt),
          inArray(devices.status, ["pending", "approved"]),
          this.authorized(userId),
          sql`exists (select 1 from sessions s where s.id = ${deviceApprovalRequests.sessionId}
          and s.user_id = ${userId} and s.device_id = ${devices.id} and s.expires_at > ${now})`,
        ),
      )
      .get();
  }

  approvalReceipt(session: TargetSession, requestId: string) {
    return this.db
      .select({ receipt: deviceApprovalRequests.receipt })
      .from(deviceApprovalRequests)
      .innerJoin(devices, eq(devices.id, deviceApprovalRequests.targetDeviceId))
      .innerJoin(deviceKeyGrants, eq(deviceKeyGrants.targetDeviceId, devices.id))
      .innerJoin(users, eq(users.id, deviceApprovalRequests.userId))
      .where(
        and(
          eq(deviceApprovalRequests.userId, session.userId),
          eq(deviceApprovalRequests.targetDeviceId, session.deviceId),
          eq(deviceApprovalRequests.sessionId, session.id),
          eq(deviceApprovalRequests.requestId, requestId),
          gt(deviceApprovalRequests.expiresAt, now),
          eq(devices.userId, session.userId),
          eq(devices.status, "approved"),
          eq(deviceKeyGrants.userId, session.userId),
          eq(deviceKeyGrants.accessKeyVersion, users.accessKeyVersion),
          sql`json_extract(${deviceApprovalRequests.receipt}, '$.grantId') = ${deviceKeyGrants.id}`,
          sql`json_extract(${deviceApprovalRequests.receipt}, '$.bundleVersion') = ${users.bundleVersion}`,
          sql`exists (select 1 from devices a where a.id = ${deviceKeyGrants.approverDeviceId}
          and a.user_id = ${session.userId} and a.status = 'approved')`,
          this.authorized(session.userId),
        ),
      )
      .get();
  }

  protected approvalReceiptStatement(
    userId: string,
    targetId: string,
    receipt: OobApprovalCommit & { grantId: string },
  ) {
    return this.db
      .update(deviceApprovalRequests)
      .set({ receipt })
      .where(
        and(
          eq(deviceApprovalRequests.userId, userId),
          eq(deviceApprovalRequests.targetDeviceId, targetId),
          eq(deviceApprovalRequests.requestId, receipt.requestId),
          isNull(deviceApprovalRequests.receipt),
          sql`changes() = 1`,
        ),
      );
  }
}
