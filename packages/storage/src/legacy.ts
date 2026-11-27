import * as v from "valibot";
import { idSchema, keyBundleSchema, keyResponseSchema } from "@veylo/shared";
import { type AccountKind } from "./accounts";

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
  if (candidates.size !== 1)
    throw new Error("旧ローカルストレージのアカウント識別子が一致しません");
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
