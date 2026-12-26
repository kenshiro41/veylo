import { and, count, eq, sql } from "drizzle-orm";
import { type DrizzleD1Database } from "drizzle-orm/d1";
import { type KeyBundle } from "@veylo/shared";
import {
  KEY_HISTORY_PAGE_SIZE,
  REGISTER_HISTORY_BYTE_LIMIT,
  REGISTER_HISTORY_SEGMENT_LIMIT,
  type KeyHistorySegment,
} from "@veylo/shared/key-history";
import { registrationKeyHistory } from "./schema";

const segmentId = (segment: KeyHistorySegment) => `${segment.vaultId}:${segment.head.keyVersion}`;

export async function stageRegistrationKeyHistory(
  db: DrizzleD1Database,
  bundleId: string,
  challengeId: string,
  segments: KeyHistorySegment[],
) {
  if (
    segments.length === 0 ||
    segments.length > KEY_HISTORY_PAGE_SIZE ||
    segments.some(({ kind }) => kind !== "personal") ||
    new Set(segments.map(segmentId)).size !== segments.length
  ) {
    return false;
  }
  const incoming = JSON.stringify(segments);
  const challenge = sql`select expires_at from auth_challenges
    where id = ${challengeId} and purpose = 'register' and user_id = ${bundleId}
    and expires_at > cast(unixepoch('subsec') * 1000 as integer)
    and not exists (select 1 from users where id = ${bundleId})`;
  const batch = await db.batch([
    db
      .insert(registrationKeyHistory)
      .select(sql`with incoming as (
        select json_extract(value, '$.vaultId') as vault_id,
          json_extract(value, '$.head.keyVersion') as key_version, value as segment
        from json_each(${incoming})
      ), page as (
        select incoming.*, previous.segment as prior from incoming
        left join registration_key_history previous on previous.challenge_id = ${challengeId}
          and previous.vault_id = incoming.vault_id and previous.key_version = incoming.key_version
      ), quota as (
        select count(*) as slots, coalesce(sum(length(cast(segment as blob))), 0) as bytes
          from registration_key_history where challenge_id = ${challengeId}
      )
      select ${challengeId}, page.vault_id, page.key_version, page.segment, active.expires_at
      from page, quota, (${challenge}) active
      where page.prior is null
        and not exists (select 1 from page where prior is not null and prior is not segment)
        and quota.slots + (select count(*) from page where prior is null) <= ${REGISTER_HISTORY_SEGMENT_LIMIT}
        and quota.bytes + (select coalesce(sum(length(cast(segment as blob))), 0)
          from page where prior is null) <= ${REGISTER_HISTORY_BYTE_LIMIT}`)
      .onConflictDoNothing(),
    db
      .select({ matching: count() })
      .from(registrationKeyHistory)
      .innerJoin(
        sql`json_each(${incoming}) item`,
        sql`${registrationKeyHistory.vaultId} = json_extract(item.value, '$.vaultId')
          and ${registrationKeyHistory.keyVersion} = json_extract(item.value, '$.head.keyVersion')
          and ${registrationKeyHistory.segment} = item.value`,
      )
      .where(and(eq(registrationKeyHistory.challengeId, challengeId), sql`exists (${challenge})`)),
  ]);
  return batch[1].at(0)?.matching === segments.length;
}

export async function registrationKeyArchive(
  db: DrizzleD1Database,
  bundle: KeyBundle,
  challengeId?: string,
) {
  const staged = challengeId
    ? await db
        .select({ segment: registrationKeyHistory.segment })
        .from(registrationKeyHistory)
        .where(eq(registrationKeyHistory.challengeId, challengeId))
        .limit(REGISTER_HISTORY_SEGMENT_LIMIT + 1)
    : [];
  const remaining = new Map(staged.map(({ segment }) => [segmentId(segment), segment]));
  const archive: KeyHistorySegment[] = [];
  for (const { history, id, legacyRecovery } of bundle.vaults) {
    if (!history) continue;
    archive.push(history);
    let root = history;
    while (root.previous) {
      const predecessorId = `${id}:${root.previous.keyVersion}`;
      const predecessor = remaining.get(predecessorId);
      if (!predecessor || predecessor.head.digest !== root.previous.digest) return;
      remaining.delete(predecessorId);
      archive.push(predecessor);
      root = predecessor;
    }
    const legacyVersions = legacyRecovery?.map(({ keyVersion }) => keyVersion);
    if (JSON.stringify(root.keyVersions) !== JSON.stringify(legacyVersions)) return;
  }
  if (remaining.size === 0) return archive;
}
