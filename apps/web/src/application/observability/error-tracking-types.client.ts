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
