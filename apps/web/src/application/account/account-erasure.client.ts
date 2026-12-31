import * as v from "valibot";
import { runtime } from "@/application/vault-runtime.client";
import { isCloudAccount, useVault } from "@/application/vault-state.client";
import { logout } from "@/application/vault.client";
import { api, ApiError } from "@veylo/api-client";
import { assertPasskey, withSessionChange } from "./passkeys.client";

const receiptKey = (accountId: string) => `veylo-account-erasure-receipt:${accountId}`;

const receiptSchema = v.object({
  requestId: v.pipe(v.string(), v.uuid()),
  secret: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
  workspaceIds: v.array(v.string()),
  submitted: v.optional(v.boolean()),
});
function receipt(accountId: string) {
  try {
    const result = v.safeParse(
      receiptSchema,
      JSON.parse(localStorage.getItem(receiptKey(accountId)) ?? "null"),
    );
    return result.success ? result.output : undefined;
  } catch {
    return;
  }
}
export function submittedAccounts() {
  return Object.keys(localStorage)
    .filter((key) => key.startsWith(receiptKey("")))
    .map((key) => key.slice(receiptKey("").length))
    .filter((id) => receipt(id)?.submitted);
}

function randomSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function readErasureReceipt(accountId: string) {
  return receipt(accountId);
}

export async function prepareAccountErasure(expectedUserId: string) {
  assertErasureReady(expectedUserId);
  const existing = receipt(expectedUserId);
  if (existing && !existing.submitted) return existing;
  // Only a successful prepare fences the previous request and permits replacing its receipt.
  const prepared = await withAccountErasureGuard(expectedUserId, () =>
    api.v1.account.erasure.prepare(expectedUserId),
  );
  const next = { ...prepared, secret: randomSecret() };
  localStorage.setItem(receiptKey(expectedUserId), JSON.stringify(next));
  return next;
}

function assertErasureReady(expectedUserId: string) {
  const state = useVault.getState();
  if (state.phase !== "open" || !isCloudAccount(state) || state.accountId !== expectedUserId) {
    throw new Error("クラウド保管庫をオンラインで開いてから退会してください");
  }
  if (runtime.editorLock.status !== "held" || state.session?.userId !== expectedUserId) {
    throw new Error("この端末で対象の保管庫を開いてください");
  }
  if (!navigator.onLine || !state.session.approved || state.pendingKeys) {
    throw new Error("オンラインで認証済みの端末から退会してください");
  }
  if (
    state.pending > 0 ||
    state.unsaved > 0 ||
    state.conflicts > 0 ||
    state.saveFailed ||
    state.syncStatus !== "同期済み" ||
    runtime.hasPendingWrites ||
    runtime.dirtyPages.size
  ) {
    throw new Error("未保存・未同期・競合中の変更を解決してから退会してください");
  }
}

async function checkStorage(accountId: string) {
  assertErasureReady(accountId);
  const store = runtime.requireStore(accountId);
  const [pending, conflicts] = await Promise.all([store.pendingCount(), store.conflicts.count()]);
  if (pending || conflicts) throw new Error("すべての保管庫の同期と競合解決を完了してください");
  assertErasureReady(accountId);
}
async function withAccountErasureGuard<T>(accountId: string, operation: () => Promise<T>) {
  return withSessionChange(async () => {
    await checkStorage(accountId);
    return operation();
  });
}

export function resetAccountErasure(expectedUserId: string) {
  localStorage.removeItem(receiptKey(expectedUserId));
}

function handleErasureConflict(accountId: string, requestId: string, error: ApiError): never {
  if (error.code === "ERASURE_NOT_AUTHORIZED" || error.code === "ERASURE_CONFLICT") {
    if (receipt(accountId)?.requestId === requestId) resetAccountErasure(accountId);
    throw new Error("退会対象をもう一度確認してください。", { cause: error });
  }
  throw new Error("退会の処理状況を確認してください。", { cause: error });
}

export async function commitAccountErasure(expectedUserId: string, selectedWorkspaceIds: string[]) {
  const current = receipt(expectedUserId);
  if (!current) throw new Error("退会手続きを開始してください");
  if (current.submitted) throw new Error("退会の処理状況を確認してください。");
  const expected = [...current.workspaceIds].toSorted();
  const selected = [...new Set(selectedWorkspaceIds)].toSorted();
  if (selected.length !== expected.length || selected.some((id, index) => id !== expected[index])) {
    throw new Error("共有ワークスペースの確認が完了していません");
  }
  const result = await withAccountErasureGuard(expectedUserId, async () => {
    await assertPasskey(false, runtime.requireStore(expectedUserId), current.requestId);
    await checkStorage(expectedUserId);
    const latest = receipt(expectedUserId);
    if (latest?.requestId !== current.requestId || latest.submitted) {
      throw new Error("対象を再確認してください");
    }
    localStorage.setItem(
      receiptKey(expectedUserId),
      JSON.stringify({ ...current, submitted: true }),
    );
    try {
      return await api.v1.account.erasure.commit({
        expectedUserId,
        requestId: current.requestId,
        workspaceIds: current.workspaceIds,
        confirmation: "DELETE",
        secret: current.secret,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        handleErasureConflict(expectedUserId, current.requestId, error);
      }
      // A lost response may follow a committed revocation. Never repeat the mutation.
      return api.v1.account.erasure.status(current.requestId, current.secret).catch(() => {
        throw new Error("退会の結果を確認できません。通信が戻ったら処理状況を確認してください。");
      });
    }
  });
  if (result.status === "complete") {
    localStorage.removeItem(receiptKey(expectedUserId));
  }
  if (useVault.getState().accountId === expectedUserId) await logout();
  return result.status;
}

export async function accountErasureStatus(expectedUserId: string) {
  const current = receipt(expectedUserId);
  if (!current) throw new Error("照会情報がありません");
  const result = await api.v1.account.erasure.status(current.requestId, current.secret);
  if (result.status === "complete") resetAccountErasure(expectedUserId);
  return result;
}
