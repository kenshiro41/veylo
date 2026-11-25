import { ApiError } from "@veylo/api-client";
import { isRecord } from "@veylo/shared";

export type ErrorCategory =
  | "runtime"
  | "react_boundary"
  | "indexeddb"
  | "crypto"
  | "service_worker"
  | "sync"
  | "auth";

export type ErrorOperation =
  | "uncaught_error"
  | "unhandled_rejection"
  | "react_render"
  | "idb_save"
  | "idb_read"
  | "backup_export"
  | "backup_restore"
  | "notion_import"
  | "crypto_unlock"
  | "crypto_decrypt"
  | "crypto_encrypt"
  | "crypto_verify"
  | "sw_register"
  | "sw_update"
  | "sync_pull"
  | "sync_push"
  | "sync_stream"
  | "sync_ws"
  | "auth_session"
  | "app_action";

export type FrontendErrorCode =
  | "UNCAUGHT_EXCEPTION"
  | "UNHANDLED_REJECTION"
  | "REACT_ERROR_BOUNDARY"
  | "IDB_QUOTA_EXCEEDED"
  | "IDB_TRANSACTION_FAILED"
  | "IDB_STORAGE_FAILED"
  | "BACKUP_EXPORT_FAILED"
  | "BACKUP_RESTORE_FAILED"
  | "NOTION_IMPORT_FAILED"
  | "CRYPTO_OPERATION_FAILED"
  | "CRYPTO_UNAUTHENTICATED_ITEM"
  | "CRYPTO_INVALID_PAGE_PAYLOAD"
  | "CRYPTO_UNAUTHENTICATED_NAVIGATION"
  | "CRYPTO_KEY_ROLLBACK_DETECTED"
  | "CRYPTO_KEY_TAMPER_DETECTED"
  | "SW_REGISTER_FAILED"
  | "SW_UPDATE_FAILED"
  | "SYNC_HTTP_5XX"
  | "SYNC_CONFLICT"
  | "SYNC_ROLLBACK"
  | "SYNC_MUTATION_REUSE"
  | "SYNC_KEY_REFRESH_REQUIRED"
  | "SYNC_CURSOR_MISMATCH"
  | "SYNC_WS_PROTOCOL_ERROR"
  | "SYNC_WS_TIMEOUT"
  | "SYNC_ATTACHMENT_TAMPER_DETECTED"
  | "SYNC_FAILED"
  | "AUTH_SESSION_FAILED"
  | "INTERNAL_ERROR";

export type ScreenCategory =
  | "loading"
  | "setup"
  | "locked"
  | "workspace"
  | "settings"
  | "devices"
  | "workspaces"
  | "history"
  | "conflicts"
  | "restore"
  | "delete"
  | "import";

export type MechanismType =
  | "generic"
  | "onuncaughtexception"
  | "onunhandledrejection"
  | "react_error_boundary";

export interface PostHogStackFrame {
  platform: "web:javascript";
  filename: string;
  function: string;
  lineno: number;
  colno: number;
  in_app: true;
}

export interface PostHogExceptionEntry {
  type: string;
  value: FrontendErrorCode;
  mechanism: { handled: boolean; type: MechanismType; synthetic: false };
  stacktrace?: { type: "raw"; frames: PostHogStackFrame[] };
}

export interface PostHogExceptionProperties {
  token: string;
  distinct_id: string;
  $lib: "veylo-posthog-error-tracking";
  $lib_version: string;
  $release: string;
  $process_person_profile: false;
  $geoip_disable: true;
  $exception_level: "error";
  $exception_type: string;
  $exception_message: FrontendErrorCode;
  $exception_fingerprint: string;
  $exception_list: PostHogExceptionEntry[];
  app_version: string;
  environment: "production" | "development" | "test";
  category: ErrorCategory;
  operation: ErrorOperation;
  error_code: FrontendErrorCode;
  screen: ScreenCategory;
  handled: boolean;
  http_status?: number;
}

export interface PostHogExceptionEvent {
  api_key: string;
  event: "$exception";
  distinct_id: string;
  timestamp: string;
  properties: PostHogExceptionProperties;
}

export interface ErrorCaptureContext {
  category?: ErrorCategory;
  operation?: ErrorOperation;
  errorCode?: FrontendErrorCode;
  screen?: ScreenCategory;
  handled?: boolean;
  mechanismType?: MechanismType;
}

type MatchedRule = {
  category: ErrorCategory;
  defaultOp: ErrorOperation;
  errorCode?: FrontendErrorCode;
};

export const ALLOWED_CATEGORIES: ReadonlySet<string> = new Set<ErrorCategory>([
  "runtime",
  "react_boundary",
  "indexeddb",
  "crypto",
  "service_worker",
  "sync",
  "auth",
]);
export const ALLOWED_OPERATIONS: ReadonlySet<string> = new Set<ErrorOperation>([
  "uncaught_error",
  "unhandled_rejection",
  "react_render",
  "idb_save",
  "idb_read",
  "backup_export",
  "backup_restore",
  "notion_import",
  "crypto_unlock",
  "crypto_decrypt",
  "crypto_encrypt",
  "crypto_verify",
  "sw_register",
  "sw_update",
  "sync_pull",
  "sync_push",
  "sync_stream",
  "sync_ws",
  "auth_session",
  "app_action",
]);
export const ALLOWED_ERROR_CODES: ReadonlySet<string> = new Set<FrontendErrorCode>([
  "UNCAUGHT_EXCEPTION",
  "UNHANDLED_REJECTION",
  "REACT_ERROR_BOUNDARY",
  "IDB_QUOTA_EXCEEDED",
  "IDB_TRANSACTION_FAILED",
  "IDB_STORAGE_FAILED",
  "BACKUP_EXPORT_FAILED",
  "BACKUP_RESTORE_FAILED",
  "NOTION_IMPORT_FAILED",
  "CRYPTO_OPERATION_FAILED",
  "CRYPTO_UNAUTHENTICATED_ITEM",
  "CRYPTO_INVALID_PAGE_PAYLOAD",
  "CRYPTO_UNAUTHENTICATED_NAVIGATION",
  "CRYPTO_KEY_ROLLBACK_DETECTED",
  "CRYPTO_KEY_TAMPER_DETECTED",
  "SW_REGISTER_FAILED",
  "SW_UPDATE_FAILED",
  "SYNC_HTTP_5XX",
  "SYNC_CONFLICT",
  "SYNC_ROLLBACK",
  "SYNC_MUTATION_REUSE",
  "SYNC_KEY_REFRESH_REQUIRED",
  "SYNC_CURSOR_MISMATCH",
  "SYNC_WS_PROTOCOL_ERROR",
  "SYNC_WS_TIMEOUT",
  "SYNC_ATTACHMENT_TAMPER_DETECTED",
  "SYNC_FAILED",
  "AUTH_SESSION_FAILED",
  "INTERNAL_ERROR",
]);
export const ALLOWED_SCREENS: ReadonlySet<string> = new Set<ScreenCategory>([
  "loading",
  "setup",
  "locked",
  "workspace",
  "settings",
  "devices",
  "workspaces",
  "history",
  "conflicts",
  "restore",
  "delete",
  "import",
]);
const ALLOWED_ERROR_TYPES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "DOMException",
  "ApiError",
  "ZodError",
  "OperationError",
  "QuotaExceededError",
  "TransactionInactiveError",
  "InvalidStateError",
  "UnknownError",
]);
const ALLOWED_MECHANISMS: ReadonlySet<string> = new Set<MechanismType>([
  "generic",
  "onuncaughtexception",
  "onunhandledrejection",
  "react_error_boundary",
]);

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
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SAFE_FILENAME_PATTERN = /^\/(?:assets\/)?[A-Za-z0-9._-]{1,80}\.(?:js|mjs|ts|tsx)$/;
const SAFE_FUNCTION_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$.<>]{0,63}$/;
const UNSAFE_SCHEME_PATTERN = /^(?:chrome|moz|safari(?:-web)?)-extension:|^(?:blob|data):/i;
export const PROJECT_KEY_PATTERN = /^phc_[A-Za-z0-9_-]{8,128}$/;

function normalizeUrlPathname(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl, "https://veylo.local");
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const segments = url.pathname.split("/").filter(Boolean);
    const basename = segments.at(-1);
    if (!basename || UUID_PATTERN.test(basename)) return null;
    return segments.at(-2) === "assets" ? `/assets/${basename}` : `/${basename}`;
  } catch {
    return null;
  }
}

export function sanitizeFilename(rawLocation: string): string | null {
  const withoutQuery = rawLocation.split(/[?#]/)[0]?.trim() ?? "";
  if (!withoutQuery || UNSAFE_SCHEME_PATTERN.test(withoutQuery)) return null;
  const normalized = normalizeUrlPathname(withoutQuery);
  return normalized && SAFE_FILENAME_PATTERN.test(normalized) ? normalized : null;
}

export function sanitizeFunctionName(rawName?: string): string {
  const cleaned = (rawName ?? "").trim().replace(/^(?:async\s+)?(?:Object\.)?/, "");
  const isSafe =
    Boolean(cleaned) && !UUID_PATTERN.test(cleaned) && SAFE_FUNCTION_PATTERN.test(cleaned);
  return isSafe ? cleaned : "anonymous";
}

function parseFrameLocation(
  raw: string,
): { location: string; lineno: number; colno: number } | null {
  const match = /^(.*):(\d+):(\d+)$/.exec(raw.trim());
  if (!match) return null;
  const lineno = Number(match[2]);
  const colno = Number(match[3]);
  const validRange = lineno >= 1 && lineno <= 10_000_000 && colno >= 1 && colno <= 10_000_000;
  return validRange ? { location: match[1], lineno, colno } : null;
}

function splitStackFrameParts(trimmed: string): { fnName?: string; target: string } | null {
  if (trimmed.startsWith("at ")) {
    const body = trimmed.slice(3).trim();
    const parenStart = body.lastIndexOf("(");
    if (parenStart !== -1 && body.endsWith(")"))
      return { fnName: body.slice(0, parenStart).trim(), target: body.slice(parenStart + 1, -1) };
    return { target: body };
  }
  const atIndex = trimmed.indexOf("@");
  return atIndex !== -1
    ? { fnName: trimmed.slice(0, atIndex), target: trimmed.slice(atIndex + 1) }
    : null;
}

export function parseStackLine(line: string): PostHogStackFrame | null {
  const parts = splitStackFrameParts(line.trim());
  const parsed = parts ? parseFrameLocation(parts.target) : null;
  const filename = parsed ? sanitizeFilename(parsed.location) : null;
  if (!parts || !parsed || !filename) return null;
  return {
    platform: "web:javascript",
    filename,
    function: sanitizeFunctionName(parts.fnName),
    lineno: parsed.lineno,
    colno: parsed.colno,
    in_app: true,
  };
}

export function sanitizeStackFrames(stack: unknown): {
  frames: PostHogStackFrame[];
  fromExtension: boolean;
} {
  if (typeof stack !== "string" || !stack) return { frames: [], fromExtension: false };
  if (/(?:chrome|moz|safari(?:-web)?)-extension:\/\//i.test(stack))
    return { frames: [], fromExtension: true };
  const frames: PostHogStackFrame[] = [];
  for (const line of stack.split("\n")) {
    const frame = parseStackLine(line);
    if (frame) frames.push(frame);
    if (frames.length >= 15) break;
  }
  return { frames, fromExtension: false };
}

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

function isValidStackFrame(frame: PostHogStackFrame): boolean {
  const validPath =
    SAFE_FILENAME_PATTERN.test(frame.filename) && !UUID_PATTERN.test(frame.filename);
  const validPos =
    Number.isInteger(frame.lineno) &&
    frame.lineno > 0 &&
    Number.isInteger(frame.colno) &&
    frame.colno > 0;
  return validPath && SAFE_FUNCTION_PATTERN.test(frame.function) && validPos;
}

function hasAllowedProperties(props: PostHogExceptionProperties): boolean {
  return (
    ALLOWED_CATEGORIES.has(props.category) &&
    ALLOWED_OPERATIONS.has(props.operation) &&
    ALLOWED_ERROR_CODES.has(props.error_code) &&
    ALLOWED_SCREENS.has(props.screen)
  );
}

function sanitizeExceptionEntry(
  entry: PostHogExceptionEntry | undefined,
  errorCode: FrontendErrorCode,
): PostHogExceptionEntry | null {
  if (!entry || !ALLOWED_ERROR_CODES.has(entry.value)) return null;
  const knownType = ALLOWED_ERROR_TYPES.has(entry.type) || ALLOWED_ERROR_CODES.has(entry.type);
  const safeType = knownType ? entry.type : "Error";
  const safeMechanism = ALLOWED_MECHANISMS.has(entry.mechanism.type)
    ? entry.mechanism.type
    : "generic";
  const safeFrames = (entry.stacktrace?.frames ?? []).filter(isValidStackFrame).slice(0, 15);
  return {
    type: safeType,
    value: errorCode,
    mechanism: { handled: entry.mechanism.handled, type: safeMechanism, synthetic: false },
    ...(safeFrames.length ? { stacktrace: { type: "raw", frames: safeFrames } } : {}),
  };
}

export function sanitizePostHogEvent(event: PostHogExceptionEvent): PostHogExceptionEvent | null {
  if (!PROJECT_KEY_PATTERN.test(event.api_key)) return null;
  const props = event.properties;
  if (!hasAllowedProperties(props)) return null;
  const safeEntry = sanitizeExceptionEntry(props.$exception_list[0], props.error_code);
  if (!safeEntry) return null;
  const fingerprint = `${props.category}:${props.operation}:${props.error_code}`;
  return {
    api_key: event.api_key,
    event: "$exception",
    distinct_id: event.distinct_id,
    timestamp: event.timestamp,
    properties: {
      token: event.api_key,
      distinct_id: event.distinct_id,
      $lib: "veylo-posthog-error-tracking",
      $lib_version: props.app_version,
      $release: props.app_version,
      $process_person_profile: false,
      $geoip_disable: true,
      $exception_level: "error",
      $exception_type: safeEntry.type,
      $exception_message: props.error_code,
      $exception_fingerprint: fingerprint,
      $exception_list: [safeEntry],
      app_version: props.app_version,
      environment: props.environment,
      category: props.category,
      operation: props.operation,
      error_code: props.error_code,
      screen: props.screen,
      handled: props.handled,
      ...(typeof props.http_status === "number" ? { http_status: props.http_status } : {}),
    },
  };
}
