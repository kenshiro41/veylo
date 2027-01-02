import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { errorMessage } from "@/application/vault-error.client";
import { useVault } from "@/application/vault-state.client";
import { ApiError } from "@veylo/api-client";

beforeEach(() => useVault.reset());
afterEach(() => useVault.reset());

it("merges partial updates, supports functional updaters, resets optional fields, and unsubscribes cleanly", () => {
  const seen: number[] = [];
  const listener = vi.fn((state: ReturnType<typeof useVault.getState>) => {
    seen.push(state.pending);
  });
  const unsubscribe = useVault.subscribe(listener);

  useVault.setState({ pending: 1, approvalNotice: "approved" });
  expect(useVault.getState()).toMatchObject({ pending: 1, approvalNotice: "approved" });

  useVault.setState((prev) => ({ pending: prev.pending + 2 }));
  expect(useVault.getState().pending).toBe(3);

  useVault.setState((prev) => prev);
  expect(seen).toStrictEqual([1, 3]);

  useVault.reset({ phase: "setup" });
  expect(useVault.getState()).toMatchObject({ phase: "setup", pending: 0 });
  expect("approvalNotice" in useVault.getState()).toBe(false);
  expect(seen).toStrictEqual([1, 3, 0]);

  unsubscribe();
  useVault.setState({ pending: 99 });
  expect(seen).toStrictEqual([1, 3, 0]);
});

it("isolates uncachedPages Set instances across reset calls", () => {
  useVault.reset();
  const firstSet = useVault.getState().uncachedPages;
  firstSet.add("page-1");

  useVault.reset();
  const secondSet = useVault.getState().uncachedPages;
  expect(secondSet).not.toBe(firstSet);
  expect(secondSet.size).toBe(0);
});

it.for([
  [
    new ApiError(401, { error: "SESSION_EXPIRED" }),
    "セッションの有効期限が切れました。もう一度パスキーでログインしてください",
  ],
  [
    new ApiError(409, { error: "ERASURE_IN_PROGRESS" }),
    "退会処理は既に進行中です。処理状況を確認してください",
  ],
  [new ApiError(401, {}), "セッションが無効か期限切れです。もう一度パスキーでログインしてください"],
  [
    new ApiError(403, {}),
    "この操作を実行する権限がありません。端末承認またはパスキーでの再認証を確認してください",
  ],
  [new TypeError("Failed to fetch"), "通信に失敗しました。接続を確認して再試行してください"],
  [
    new Error("SW_INSTALL_REDUNDANT:aborted"),
    "アプリの更新を完了できませんでした。しばらく待ってから再読み込みしてください",
  ],
  [
    new Error("SW_ACTIVATE_TIMEOUT"),
    "アプリの更新適用がタイムアウトしました。ページを再読み込みしてください",
  ],
] as const)("maps API and browser errors to Japanese user messages", ([error, expected]) => {
  expect(errorMessage(error)).toBe(expected);
});
