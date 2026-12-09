import { version as appVersion } from "../../../../package.json";

type FailureCode =
  | "API_REQUEST_FAILED"
  | "SYNC_NOTIFICATION_FAILED"
  | "DEVICE_NOTIFICATION_FAILED"
  | "WS_BROADCAST_FAILED"
  | "WS_SYNC_FAILED"
  | "WS_CONNECTION_FAILED";

type ObservabilityOperation =
  | "api_request"
  | "auth_verify"
  | "turnstile_verify"
  | "sync_pull"
  | "sync_push"
  | "sync_notify"
  | "ws_connect"
  | "ws_push"
  | "ws_read"
  | "ws_broadcast"
  | "ws_connection";

export interface ObservabilityLogContext {
  operation?: ObservabilityOperation;
  appOrigin?: string;
  correlationId?: string | null;
  status?: number;
  durationMs?: number;
  d1Writes?: number;
  reconnect?: boolean;
}

interface StructuredLogEntry {
  level: "error" | "warn" | "info";
  operation: ObservabilityOperation;
  error_code: string | null;
  app_version: string;
  environment: "production" | "development";
  correlation_id: string;
  status?: number;
  duration_ms?: number;
  d1_writes?: number;
  reconnect?: boolean;
}

const DEFAULT_OPERATION: Record<FailureCode, ObservabilityOperation> = {
  API_REQUEST_FAILED: "api_request",
  SYNC_NOTIFICATION_FAILED: "sync_notify",
  DEVICE_NOTIFICATION_FAILED: "ws_broadcast",
  WS_BROADCAST_FAILED: "ws_broadcast",
  WS_SYNC_FAILED: "ws_push",
  WS_CONNECTION_FAILED: "ws_connection",
};

const CORRELATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let normalSampleRate = 0.05;

export function setObservabilitySampleRate(rate: number) {
  normalSampleRate = rate;
}

export function resolveEnvironment(appOrigin?: string): "production" | "development" {
  return appOrigin?.startsWith("https://") ? "production" : "development";
}

export function correlationId(candidate?: string | null): string {
  return candidate && CORRELATION_ID_PATTERN.test(candidate) ? candidate : crypto.randomUUID();
}

export function operationForPath(path: string, method: string): ObservabilityOperation {
  if (path === "/api/turnstile/verify") return "turnstile_verify";
  if (
    path.startsWith("/api/auth/") ||
    path.startsWith("/api/devices/recover/") ||
    path.startsWith("/api/account/recovery-key/")
  ) {
    return "auth_verify";
  }
  if (path === "/api/sync") return method === "POST" ? "sync_push" : "sync_pull";
  if (path.endsWith("/socket")) return "ws_connect";
  return "api_request";
}

export function buildLogEntry(
  level: StructuredLogEntry["level"],
  operation: ObservabilityOperation,
  errorCode: string | null,
  context: ObservabilityLogContext = {},
): StructuredLogEntry {
  return {
    level,
    operation,
    error_code: errorCode,
    app_version: appVersion,
    environment: resolveEnvironment(context.appOrigin),
    correlation_id: correlationId(context.correlationId),
    ...(context.status !== undefined ? { status: context.status } : {}),
    ...(context.durationMs !== undefined
      ? { duration_ms: Math.max(0, Math.round(context.durationMs)) }
      : {}),
    ...(context.d1Writes !== undefined ? { d1_writes: context.d1Writes } : {}),
    ...(context.reconnect !== undefined ? { reconnect: context.reconnect } : {}),
  };
}

export function logFailure(code: FailureCode, context: ObservabilityLogContext = {}) {
  const { error } = console;
  const entry = buildLogEntry("error", context.operation ?? DEFAULT_OPERATION[code], code, context);
  error(JSON.stringify(entry));
  return entry;
}

export function logOperation(
  operation: ObservabilityOperation,
  errorCode: string | null,
  context: ObservabilityLogContext = {},
  sampleValue = Math.random(),
): StructuredLogEntry | null {
  if (errorCode === null && !(normalSampleRate > 0 && sampleValue < normalSampleRate)) return null;
  const { info } = console;
  const entry = buildLogEntry(errorCode === null ? "info" : "warn", operation, errorCode, context);
  info(JSON.stringify(entry));
  return entry;
}
