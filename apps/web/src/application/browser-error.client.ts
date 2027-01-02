const browserErrorMessages = new Map([
  [
    "QuotaExceededError",
    "保存領域が不足しています。画面を閉じず、サイトデータを削除せずに空き容量を増やして再試行してください。保存後は暗号化バックアップを確認してください。",
  ],
  ["NotAllowedError", "パスキーの確認が完了しませんでした。パスキーを選び直して再試行してください"],
  [
    "OperationError",
    "暗号化データを開けませんでした。パスキー、復旧キー、またはバックアップファイルを確認してください",
  ],
]);
export function browserErrorMessage(error: unknown) {
  const cause = error instanceof Error && error.cause instanceof DOMException ? error.cause : error;
  if (
    error instanceof Error &&
    "inner" in error &&
    ["AbortError", "PrematureCommitError"].includes(error.name)
  ) {
    return "保存処理が中断されました。サイトデータを削除せず、空き容量を確認して再試行してください。";
  }
  if (!(cause instanceof Error)) return;
  const mapped = browserErrorMessages.get(cause.name);
  if (mapped) return mapped;
  if (cause.message.startsWith("SW_INSTALL_REDUNDANT")) {
    return "アプリの更新を完了できませんでした。しばらく待ってから再読み込みしてください";
  }
  if (cause.message === "SW_ACTIVATE_TIMEOUT") {
    return "アプリの更新適用がタイムアウトしました。ページを再読み込みしてください";
  }
  if (
    cause instanceof TypeError &&
    /^(Failed to fetch|Load failed|NetworkError)/i.test(cause.message)
  ) {
    return "通信に失敗しました。接続を確認して再試行してください";
  }
}
