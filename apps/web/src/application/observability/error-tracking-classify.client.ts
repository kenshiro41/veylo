import { ALLOWED_ERROR_TYPES } from "@/application/observability/error-tracking-allowlist.client";
import type {
  ErrorCategory,
  ErrorOperation,
  FrontendErrorCode,
  ErrorCaptureContext,
  MechanismType,
} from "@/application/observability/error-tracking-types.client";
import { ApiError } from "@veylo/api-client";
import { isRecord } from "@veylo/shared";

type MatchedRule = {
  category: ErrorCategory;
  defaultOp: ErrorOperation;
  errorCode?: FrontendErrorCode;
};

const DOM_ERROR_MAP = new Map<string, Required<MatchedRule>>([
  [
    "QuotaExceededError",
    { category: "indexeddb", defaultOp: "idb_save", errorCode: "IDB_QUOTA_EXCEEDED" },
  ],
  [
    "TransactionInactiveError",
    { category: "indexeddb", defaultOp: "idb_save", errorCode: "IDB_TRANSACTION_FAILED" },
  ],
  [
    "InvalidStateError",
    { category: "indexeddb", defaultOp: "idb_save", errorCode: "IDB_TRANSACTION_FAILED" },
  ],
  [
    "VersionError",
    { category: "indexeddb", defaultOp: "idb_save", errorCode: "IDB_TRANSACTION_FAILED" },
  ],
  [
    "UnknownError",
    { category: "indexeddb", defaultOp: "idb_save", errorCode: "IDB_TRANSACTION_FAILED" },
  ],
  [
    "ConstraintError",
    { category: "indexeddb", defaultOp: "idb_save", errorCode: "IDB_TRANSACTION_FAILED" },
  ],
  [
    "ReadOnlyError",
    { category: "indexeddb", defaultOp: "idb_save", errorCode: "IDB_TRANSACTION_FAILED" },
  ],
  [
    "DatabaseClosedError",
    { category: "indexeddb", defaultOp: "idb_save", errorCode: "IDB_TRANSACTION_FAILED" },
  ],
  [
    "OperationError",
    { category: "crypto", defaultOp: "crypto_decrypt", errorCode: "CRYPTO_OPERATION_FAILED" },
  ],
  [
    "DataError",
    { category: "crypto", defaultOp: "crypto_decrypt", errorCode: "CRYPTO_OPERATION_FAILED" },
  ],
  [
    "InvalidAccessError",
    { category: "crypto", defaultOp: "crypto_decrypt", errorCode: "CRYPTO_OPERATION_FAILED" },
  ],
]);

const MESSAGE_RULES: [string, ErrorCategory, ErrorOperation, FrontendErrorCode][] = [
  ["認証できない更新を隔離しました", "crypto", "crypto_decrypt", "CRYPTO_UNAUTHENTICATED_ITEM"],
  [
    "認証できないページ一覧の更新を隔離しました",
    "crypto",
    "crypto_decrypt",
    "CRYPTO_UNAUTHENTICATED_NAVIGATION",
  ],
  ["不正なページ更新を隔離しました", "crypto", "crypto_verify", "CRYPTO_INVALID_PAGE_PAYLOAD"],
  ["CRDT の", "crypto", "crypto_verify", "CRYPTO_INVALID_PAGE_PAYLOAD"],
  ["ページ一覧と本文が一致しません", "crypto", "crypto_verify", "CRYPTO_INVALID_PAGE_PAYLOAD"],
  ["ページ一覧の識別情報が一致しません", "crypto", "crypto_verify", "CRYPTO_INVALID_PAGE_PAYLOAD"],
  [
    "鍵バージョンの巻き戻しを検出しました",
    "crypto",
    "crypto_verify",
    "CRYPTO_KEY_ROLLBACK_DETECTED",
  ],
  [
    "パスキー解除からパスワード解除への変更を拒否しました",
    "crypto",
    "crypto_verify",
    "CRYPTO_KEY_ROLLBACK_DETECTED",
  ],
  ["鍵データの差し替えを検出しました", "crypto", "crypto_verify", "CRYPTO_KEY_TAMPER_DETECTED"],
  [
    "これまでの復旧キーで開ける鍵が同期データにありません",
    "crypto",
    "crypto_verify",
    "CRYPTO_KEY_TAMPER_DETECTED",
  ],
  ["アカウントと鍵が一致しません", "crypto", "crypto_verify", "CRYPTO_KEY_TAMPER_DETECTED"],
  ["同期バージョンの巻き戻し", "sync", "sync_pull", "SYNC_ROLLBACK"],
  ["同期カーソルの巻き戻し", "sync", "sync_pull", "SYNC_ROLLBACK"],
  ["確認済みの同期履歴の欠落", "sync", "sync_pull", "SYNC_ROLLBACK"],
  ["過去の暗号文の再送", "sync", "sync_pull", "SYNC_ROLLBACK"],
  ["同期データの差し替え", "sync", "sync_pull", "SYNC_ROLLBACK"],
  ["同期カーソルがイベントと一致しません", "sync", "sync_stream", "SYNC_CURSOR_MISMATCH"],
  ["ページ同期のカーソルが一致しません", "sync", "sync_stream", "SYNC_CURSOR_MISMATCH"],
  ["ページ同期の順序が不正です", "sync", "sync_stream", "SYNC_CURSOR_MISMATCH"],
  ["同期イベントの順序が不正です", "sync", "sync_stream", "SYNC_CURSOR_MISMATCH"],
  ["ページ本文の履歴が欠落しています", "sync", "sync_stream", "SYNC_CURSOR_MISMATCH"],
  ["同期応答が送信した変更と一致しません", "sync", "sync_stream", "SYNC_CURSOR_MISMATCH"],
  ["ワークスペースの同期応答が一致しません", "sync", "sync_stream", "SYNC_CURSOR_MISMATCH"],
  ["添付データの差し替えを検出しました", "sync", "sync_push", "SYNC_ATTACHMENT_TAMPER_DETECTED"],
  ["WebSocket の応答が不正です", "sync", "sync_ws", "SYNC_WS_PROTOCOL_ERROR"],
  ["WebSocket の同期がタイムアウトしました", "sync", "sync_ws", "SYNC_WS_TIMEOUT"],
];

const API_CODE_MAP = new Map<
  string,
  { category: ErrorCategory; operation?: ErrorOperation; errorCode: FrontendErrorCode }
>([
  [
    "DEVICE_KEY_MISMATCH",
    { category: "crypto", operation: "crypto_verify", errorCode: "CRYPTO_KEY_TAMPER_DETECTED" },
  ],
  ["SYNC_ROLLBACK", { category: "sync", errorCode: "SYNC_ROLLBACK" }],
  ["MUTATION_REUSE", { category: "sync", errorCode: "SYNC_MUTATION_REUSE" }],
  ["KEY_REFRESH_REQUIRED", { category: "sync", errorCode: "SYNC_KEY_REFRESH_REQUIRED" }],
]);

const FALLBACK_CODES = new Map<string, FrontendErrorCode>([
  ["service_worker:sw_update", "SW_UPDATE_FAILED"],
  ["service_worker", "SW_REGISTER_FAILED"],
  ["indexeddb:backup_export", "BACKUP_EXPORT_FAILED"],
  ["indexeddb:backup_restore", "BACKUP_RESTORE_FAILED"],
  ["indexeddb", "IDB_STORAGE_FAILED"],
  ["crypto", "CRYPTO_OPERATION_FAILED"],
  ["sync", "SYNC_FAILED"],
  ["react_boundary", "REACT_ERROR_BOUNDARY"],
  ["runtime:unhandled_rejection", "UNHANDLED_REJECTION"],
  ["runtime:uncaught_error", "UNCAUGHT_EXCEPTION"],
]);

const IGNORED_MESSAGES = new Set([
  "保管庫はロックされています",
  "保管庫が切り替わりました",
  "保管庫の接続を閉じました",
  "オフラインです。オンラインに戻ってから同期してください",
  "WebSocket が切断されました",
]);
const IGNORED_NAMES = new Set(["NotAllowedError", "AbortError"]);

function errorName(cause: unknown): string {
  if (cause instanceof DOMException) return cause.name;
  if (cause instanceof Error && cause.cause instanceof DOMException) return cause.cause.name;
  return cause instanceof Error ? cause.name : "";
}

function isOfflineNetworkTypeError(cause: unknown, category?: ErrorCategory): boolean {
  if (!(cause instanceof TypeError) || category === "runtime") return false;
  return typeof navigator !== "undefined" && !navigator.onLine;
}

function shouldIgnoreError(cause: unknown, category?: ErrorCategory): boolean {
  if (IGNORED_NAMES.has(errorName(cause))) return true;
  if (cause instanceof Error && IGNORED_MESSAGES.has(cause.message)) return true;
  return isOfflineNetworkTypeError(cause, category);
}

function classifyApiError(
  cause: ApiError,
  defaultOp: ErrorOperation,
): {
  category: ErrorCategory;
  operation: ErrorOperation;
  errorCode: FrontendErrorCode;
  httpStatus: number;
} | null {
  const code = isRecord(cause.data) && typeof cause.data.error === "string" ? cause.data.error : "";
  const mapped = API_CODE_MAP.get(code);
  if (mapped)
    return {
      category: mapped.category,
      operation: mapped.operation ?? defaultOp,
      errorCode: mapped.errorCode,
      httpStatus: cause.status,
    };
  if (cause.status === 422)
    return {
      category: "sync",
      operation: defaultOp,
      errorCode: "SYNC_KEY_REFRESH_REQUIRED",
      httpStatus: 422,
    };
  if (cause.status === 409)
    return { category: "sync", operation: defaultOp, errorCode: "SYNC_CONFLICT", httpStatus: 409 };
  if (cause.status >= 500)
    return {
      category: "sync",
      operation: defaultOp,
      errorCode: "SYNC_HTTP_5XX",
      httpStatus: cause.status,
    };
  return null;
}

function resolveErrorType(cause: unknown, fallback: FrontendErrorCode): string {
  if (cause instanceof ApiError) return "ApiError";
  const name = errorName(cause);
  if (ALLOWED_ERROR_TYPES.has(name)) return name;
  const ctorName = cause instanceof Error ? cause.constructor.name : "";
  return ALLOWED_ERROR_TYPES.has(ctorName) ? ctorName : fallback;
}

function matchDomOrMessage(cause: unknown): MatchedRule {
  const domMatch = DOM_ERROR_MAP.get(errorName(cause));
  if (domMatch) return domMatch;
  if (cause instanceof Error) {
    const rule = MESSAGE_RULES.find(([pattern]) => cause.message.includes(pattern));
    if (rule) return { category: rule[1], defaultOp: rule[2], errorCode: rule[3] };
  }
  return { category: "runtime", defaultOp: "app_action" };
}

function fallbackErrorCode(category: ErrorCategory, operation: ErrorOperation): FrontendErrorCode {
  return (
    FALLBACK_CODES.get(`${category}:${operation}`) ??
    FALLBACK_CODES.get(category) ??
    "INTERNAL_ERROR"
  );
}

function resolveCategoryAndCode(
  cause: unknown,
  hint: ErrorCaptureContext,
): { category: ErrorCategory; operation: ErrorOperation; errorCode: FrontendErrorCode } {
  const matched = matchDomOrMessage(cause);
  const category = hint.category ?? matched.category;
  const operation = hint.operation ?? matched.defaultOp;
  const errorCode = hint.errorCode ?? matched.errorCode ?? fallbackErrorCode(category, operation);
  return { category, operation, errorCode };
}

export function classifyFrontendError(
  cause: unknown,
  hint: ErrorCaptureContext = {},
): {
  category: ErrorCategory;
  operation: ErrorOperation;
  errorCode: FrontendErrorCode;
  errorType: string;
  httpStatus?: number;
  handled: boolean;
  mechanismType: MechanismType;
} | null {
  if (!hint.errorCode && shouldIgnoreError(cause, hint.category)) return null;
  const handled = hint.handled ?? true;
  const mechanismType = hint.mechanismType ?? "generic";
  if (cause instanceof ApiError && !hint.errorCode) {
    const apiMatch = classifyApiError(cause, hint.operation ?? "sync_pull");
    return apiMatch ? { ...apiMatch, errorType: "ApiError", handled, mechanismType } : null;
  }
  const resolved = resolveCategoryAndCode(cause, hint);
  return {
    ...resolved,
    errorType: resolveErrorType(cause, resolved.errorCode),
    handled,
    mechanismType,
  };
}
