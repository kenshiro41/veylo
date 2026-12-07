import * as v from "valibot";
import { collectKeyHistory } from "@/application/key-history.client";
import { type Unlocked, itemKey, open, seal, unlockWorkspaces } from "@veylo/crypto";
import { type Backup, type Workspace, workspaceSchema } from "@veylo/shared";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import { LocalStore } from "@veylo/storage";

function incompatibleWorkspace() {
  return new Error(
    "既存の共有鍵とバックアップの鍵が異なります。空のブラウザプロファイルへ復元してください",
  );
}

async function assertMatchingKey(
  existing: Unlocked,
  incoming: Unlocked,
  vaultId: string,
  keyVersion: number,
) {
  const identity = { vaultId, keyVersion };
  const aad = "veylo:backup:workspace-key-check";
  const proof = await seal(itemKey(incoming, identity), new Uint8Array(1), aad);
  (await open(itemKey(existing, identity), proof, aad)).fill(0);
}

async function assertMatchingHistory(
  existing: Workspace,
  incoming: Workspace,
  data: { bundle: Backup["bundle"]; keys: Unlocked; history: KeyHistorySegment[] },
) {
  const { bundle, keys, history } = data;
  const candidate = new Map(keys);
  const segments = new Map(history.map((segment) => [segment.head.keyVersion, segment]));
  try {
    await unlockWorkspaces(candidate, bundle, [existing], async (_, head) =>
      segments.get(head.keyVersion),
    );
    const archived = incoming.keyVersion ?? 1;
    if (incoming.history) {
      const ancestor = segments.get(archived);
      if (ancestor?.head.digest !== incoming.history.head.digest) throw incompatibleWorkspace();
      await assertMatchingKey(candidate, keys, incoming.id, archived);
      return;
    }
    // Legacy wraps contain all generations, including the current VMK.
    for (let version = 1; version <= archived; version++) {
      await assertMatchingKey(candidate, keys, incoming.id, version);
    }
  } finally {
    candidate.clear();
  }
}

async function assertRestorableWorkspace(
  db: LocalStore,
  existing: Workspace,
  incoming: Workspace,
  data: { bundle: Backup["bundle"]; keys: Unlocked },
) {
  const current = existing.keyVersion ?? 1;
  const archived = incoming.keyVersion ?? 1;
  if (archived > current) throw incompatibleWorkspace();
  if (!incoming.access) return;
  if (!existing.access) throw incompatibleWorkspace();
  try {
    const history = existing.history
      ? [existing.history, ...(await collectKeyHistory(db, [existing.history]))]
      : [];
    // Keep the same IndexedDB transaction alive while Web Crypto authenticates the
    // destination history. Never validate against segments supplied by the backup.
    await LocalStore.waitFor(assertMatchingHistory(existing, incoming, { ...data, history }));
  } catch {
    throw incompatibleWorkspace();
  }
}

export async function restoreWorkspaces(db: LocalStore, data: Backup, keys: Unlocked) {
  const cached = v.parse(v.array(workspaceSchema), (await db.meta.get("workspaces"))?.value ?? []);
  if (!data.workspaces) return cached;
  const mergedById = new Map(cached.map((workspace) => [workspace.id, workspace]));
  for (const workspace of data.workspaces) {
    const existing = mergedById.get(workspace.id);
    if (existing) {
      await assertRestorableWorkspace(db, existing, workspace, { bundle: data.bundle, keys });
    } else {
      mergedById.set(workspace.id, workspace);
    }
  }
  const merged = [...mergedById.values()];
  await db.meta.put({ key: "workspaces", value: merged });
  return merged;
}
