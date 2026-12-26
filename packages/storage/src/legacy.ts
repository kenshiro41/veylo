import * as v from "valibot";
import { idSchema, keyBundleSchema, keyResponseSchema } from "@veylo/shared";
import { type AccountKind } from "./accounts";
import { type LocalStore } from "./index";

export interface StoredMetaEntry {
  key: string;
  value: unknown;
}

export function resolveLegacyAccount(meta: StoredMetaEntry[]): {
  accountId: string;
  kind: AccountKind;
} {
  const map = new Map(meta.map((entry) => [entry.key, entry.value]));
  const bundle = v.parse(v.optional(keyBundleSchema), map.get("bundle"));
  const pendingKeys = v.parse(v.optional(keyResponseSchema), map.get("pendingKeys"));
  const userId = v.parse(v.optional(idSchema), map.get("userId"));
  const candidates = new Set(
    [bundle?.id, pendingKeys?.bundle.id, userId].filter(
      (value): value is string => value !== undefined,
    ),
  );
  if (candidates.size !== 1) {
    throw new Error("旧ローカルストレージのアカウント識別子が一致しません");
  }
  const accountId = [...candidates][0];
  const kind: AccountKind =
    userId !== undefined ||
    map.get("keyVersion") !== undefined ||
    bundle?.passkeyAccess !== undefined ||
    pendingKeys !== undefined
      ? "cloud"
      : "local";
  return { accountId, kind };
}

export async function readLegacySnapshot(legacy: LocalStore) {
  return legacy.transaction(
    "r",
    [
      legacy.items,
      legacy.queue,
      legacy.conflicts,
      legacy.revisions,
      legacy.meta,
      legacy.attachments,
    ],
    async () => {
      const [items, queue, conflicts, revisions, meta, attachments] = await Promise.all([
        legacy.items.toArray(),
        legacy.queue.toArray(),
        legacy.conflicts.toArray(),
        legacy.revisions.toArray(),
        legacy.meta.toArray(),
        legacy.attachments.toArray(),
      ]);
      return { items, queue, conflicts, revisions, meta, attachments };
    },
  );
}

export async function copyLegacySnapshot(
  target: LocalStore,
  snapshot: Awaited<ReturnType<typeof readLegacySnapshot>>,
) {
  if ((await target.meta.get("migratedFromLegacy"))?.value === true) return;
  const counts = await Promise.all([
    target.items.count(),
    target.queue.count(),
    target.conflicts.count(),
    target.revisions.count(),
    target.meta.count(),
    target.attachments.count(),
  ]);
  if (counts.some((count) => count > 0)) {
    throw new Error("移行先のアカウントストレージに既存データが存在します");
  }
  await target.transaction(
    "rw",
    [
      target.items,
      target.queue,
      target.conflicts,
      target.revisions,
      target.meta,
      target.attachments,
    ],
    async () => {
      await target.items.bulkPut(snapshot.items);
      await target.queue.bulkPut(snapshot.queue);
      await target.conflicts.bulkPut(snapshot.conflicts);
      await target.revisions.bulkPut(snapshot.revisions);
      await target.meta.bulkPut(snapshot.meta);
      await target.attachments.bulkPut(snapshot.attachments);
      await target.meta.put({ key: "migratedFromLegacy", value: true });
    },
  );
}
