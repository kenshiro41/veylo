import * as v from "valibot";
import { browserErrorMessage } from "@/application/browser-error.client";
import { ApiError, isApiErrorCode } from "@veylo/api-client";
export const DEVICE_REVOKED_NOTICE =
  "この端末は失効されたため保管庫をロックしました。同期するにはパスキーでログインして再承認してください。";
export const isDeviceRevokedError = (e: unknown) => isApiErrorCode(e, "DEVICE_REVOKED", 401);
export const isReauthRequiredError = (e: unknown) => isApiErrorCode(e, "REAUTH_REQUIRED", 403);
const unavailableInvitation =
  "この招待は無効、期限切れ、または使用済みです。新しい招待リンクを受け取ってください";
const apiErrorMessages = new Map<string, string>([
  ["LAST_APPROVED_DEVICE", "最後の承認済み端末は失効できません。先に別の端末を承認してください"],
  ["DEVICE_REVOKED", DEVICE_REVOKED_NOTICE],
  ["INVITATION_EXPIRED", unavailableInvitation],
  ["INVITATION_UNAVAILABLE", unavailableInvitation],
  [
    "WRITE_BUDGET_EXCEEDED",
    "同期の保存上限に達しました。未送信の編集は端末に残ります。端末のデータを消さず、次の正時以降に同期を再試行してください。",
  ],
  ["WORKSPACE_READ_ONLY", "このワークスペースは閲覧のみです"],
  [
    "CRYPTO_ROLLOUT_PAUSED",
    "暗号方式の登録・移行を一時停止しています。時間をおいて再試行してください。",
  ],
  ["DEVICE_APPROVAL_REQUIRED", "別の承認済み端末でこの端末を承認してください"],
  ["REAUTH_REQUIRED", "パスキーで認証し直してから操作を再試行してください"],
  [
    "PASSKEY_INVALID",
    "パスキーを確認できませんでした。このアカウントのパスキーで再試行してください",
  ],
  ["CHALLENGE_MISSING", "パスキーの認証を最初からやり直してください"],
  ["CHALLENGE_EXPIRED", "パスキーの認証期限が切れました。もう一度お試しください"],
  ["AUTH_RETRY", "パスキーの認証を完了できませんでした。もう一度お試しください"],
  [
    "ACCOUNT_MISMATCH",
    "別のアカウントのパスキーが選択されました。この保管庫のパスキーを選び直すか、ログアウトして別アカウントに切り替えてください",
  ],
  ["SESSION_CHANGED", "セッションの状態が変わりました。もう一度パスキーで認証してください"],
  ["PASSKEY_EXISTS", "登録済みのパスキーです。別の認証器を選んでください"],
  ["PASSKEY_WRAP_MISMATCH", "パスキーの登録と保管庫の鍵が一致しません。もう一度設定してください"],
  [
    "PASSKEY_REVOKE_CONFLICT",
    "失効できませんでした。保管庫を開けるパスキーを1つ以上残してください",
  ],
  ["ACCOUNT_EXISTS", "この保管庫は登録済みです。パスキーでログインしてください"],
  ["KEY_CONFLICT", "別の端末で鍵が更新されました。同期してから再試行してください"],
  ["CLIENT_UPDATE_REQUIRED", "アプリを再読み込みしてから操作をやり直してください"],
  [
    "DEVICE_KEY_MISMATCH",
    "端末の暗号鍵または確認コードを確認できませんでした。操作をやり直してください",
  ],
  ["DEVICE_APPROVAL_CONFLICT", "この端末の承認状態が変更されました。最新の状態を確認してください"],
  [
    "RECOVERY_NOT_CONFIGURED",
    "このアカウントには復旧用認証鍵が登録されていません。承認済み端末でこの端末を承認してください",
  ],
  ["RECOVERY_KEY_INVALID", "復旧キーが正しくありません。43文字の復旧キーを確認してください"],
  [
    "GRANT_NOT_FOUND",
    "鍵共有データが見つかりません。承認済み端末で端末承認を行うか、復旧キーで解除してください",
  ],
  [
    "DEVICE_SWITCH_RETRY",
    "別アカウントへの切り替えを検出しました。もう一度パスキーを選択してください",
  ],
  ["TURNSTILE_REQUIRED", "安全確認を完了できませんでした。もう一度お試しください"],
  ["TURNSTILE_INVALID", "安全確認を完了できませんでした。もう一度お試しください"],
  ["ORIGIN_REJECTED", "許可されていない送信元からのリクエストです"],
  ["SHARE_NOT_ALLOWED", "このページの共有は許可されていません"],
  ["RATE_LIMITED", "リクエストが多すぎます。しばらく待ってから再試行してください"],
  ["KEY_REFRESH_REQUIRED", "鍵の更新が必要です。同期してから再試行してください"],
  ["INVALID_EXPIRY", "有効期限の指定が正しくありません"],
  ["DISPLAY_NAME_CONFLICT", "表示名が別の端末で更新されました。最新の状態を確認してください"],
  ["WORKSPACE_ROTATION_PENDING", "ワークスペースの鍵更新が進行中です。完了後に再試行してください"],
  ["PROFILE_CONFLICT", "プロフィールが別の端末で更新されました。最新の状態を確認してください"],
  ["ATTACHMENT_RETIRED", "添付ファイルが見つかりません"],
  ["ATTACHMENT_NOT_FOUND", "添付ファイルが見つかりません"],
  ["PUSH_DISABLED", "プッシュ通知は現在利用できません"],
  [
    "CRYPTO_ROLLOUT_PAUSED",
    "サーバーが一時的に利用できません。しばらく待ってから再試行してください",
  ],
  [
    "TURNSTILE_UNAVAILABLE",
    "サーバーが一時的に利用できません。しばらく待ってから再試行してください",
  ],
  [
    "TURNSTILE_NOT_CONFIGURED",
    "サーバーが一時的に利用できません。しばらく待ってから再試行してください",
  ],
  [
    "RATE_LIMITER_UNAVAILABLE",
    "サーバーが一時的に利用できません。しばらく待ってから再試行してください",
  ],
  [
    "RATE_LIMITER_REQUIRED",
    "サーバーが一時的に利用できません。しばらく待ってから再試行してください",
  ],
]);
const validationMessages = new Set([
  "タグ名は40文字以内で入力してください。",
  "タグは1ページにつき20個まで登録できます。不要なタグを削除してから追加してください。",
  "ページが大きすぎます。複数のページに分けてください。",
  "名前を入力してください",
  "名前は100文字以内にしてください",
  "表示名は100文字以内にしてください",
  "表示名に使用できない制御文字が含まれています",
  "アカウント表示名を入力してください",
  "アカウント表示名は64文字以内にしてください",
  "アカウント表示名に制御文字は使用できません",
]);
export const errorMessage = (error: unknown) => {
  if (error instanceof v.ValiError) {
    return validationMessages.has(error.message) ? error.message : "入力データの形式が不正です";
  }
  if (!(error instanceof ApiError)) {
    return (
      browserErrorMessage(error) ?? (error instanceof Error ? error.message : "処理に失敗しました")
    );
  }
  const message = error.code ? apiErrorMessages.get(error.code) : undefined;
  if (message) return message;
  if (error.status === 401) return "同期にはパスキーでログインしてください";
  if (error.status === 403) return "端末承認またはパスキーでの再認証が必要です";
  return `サーバーとの処理に失敗しました (${error.status})`;
};
