import { version as defaultAppVersion } from "../../../../../package.json";
import {
  ALLOWED_SCREENS,
  classifyFrontendError,
  PROJECT_KEY_PATTERN,
  sanitizePostHogEvent,
  sanitizeStackFrames,
  type ErrorCaptureContext,
  type PostHogExceptionEvent,
  type PostHogStackFrame,
  type ScreenCategory,
} from "@/application/observability/error-tracking-sanitize.client";
import { useVault } from "@/application/vault-state.client";

export {
  classifyFrontendError,
  parseStackLine,
  sanitizeFilename,
  sanitizeFunctionName,
  sanitizePostHogEvent,
  sanitizeStackFrames,
  type ErrorCaptureContext,
  type ErrorCategory,
  type ErrorOperation,
  type FrontendErrorCode,
  type MechanismType,
  type PostHogExceptionEntry,
  type PostHogExceptionEvent,
  type PostHogExceptionProperties,
  type PostHogStackFrame,
  type ScreenCategory,
} from "@/application/observability/error-tracking-sanitize.client";

export interface PostHogErrorTrackingConfig {
  apiKey: string;
  apiHost: string;
  appVersion: string;
  environment: "production" | "development" | "test";
  enabled: boolean;
  autocapture: false;
  capture_pageview: false;
  capture_pageleave: false;
  disable_session_recording: true;
  disable_surveys: true;
  disable_persistence: true;
  disable_external_dependency_loading: true;
  person_profiles: "never";
  capture_exceptions: {
    capture_unhandled_errors: true;
    capture_unhandled_rejections: true;
    capture_console_errors: false;
  };
  sampleRate: number;
  maxEventsPerWindow: number;
  windowMs: number;
  dedupeWindowMs: number;
  before_send: (event: PostHogExceptionEvent) => PostHogExceptionEvent | null;
}

export interface InitPostHogOptions {
  apiKey?: string;
  apiHost?: string;
  appVersion?: string;
  environment?: "production" | "development" | "test";
  production?: boolean;
  sampleRate?: number;
  maxEventsPerWindow?: number;
  windowMs?: number;
  dedupeWindowMs?: number;
  beforeSend?: (event: PostHogExceptionEvent) => PostHogExceptionEvent | null;
}

function validateHttpsHost(rawHost?: string): string | null {
  const candidate = (rawHost || "https://us.i.posthog.com").trim().replace(/\/+$/, "");
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" && url.origin === candidate ? url.origin : null;
  } catch {
    return null;
  }
}

function createDisabledConfig(): PostHogErrorTrackingConfig {
  return {
    apiKey: "",
    apiHost: "https://us.i.posthog.com",
    appVersion: defaultAppVersion,
    environment: "development",
    enabled: false,
    autocapture: false,
    capture_pageview: false,
    capture_pageleave: false,
    disable_session_recording: true,
    disable_surveys: true,
    disable_persistence: true,
    disable_external_dependency_loading: true,
    person_profiles: "never",
    capture_exceptions: {
      capture_unhandled_errors: true,
      capture_unhandled_rejections: true,
      capture_console_errors: false,
    },
    sampleRate: 1,
    maxEventsPerWindow: 20,
    windowMs: 60_000,
    dedupeWindowMs: 10_000,
    before_send: sanitizePostHogEvent,
  };
}

let activeConfig: PostHogErrorTrackingConfig = createDisabledConfig();
let sessionDistinctId = crypto.randomUUID();
let sentTimestamps: number[] = [];
const recentFingerprints = new Map<string, number>();
let capturedErrors = new WeakSet<object>();

export function getPostHogConfig(): Readonly<PostHogErrorTrackingConfig> {
  return activeConfig;
}

export function resetPostHogErrorTracking() {
  activeConfig = createDisabledConfig();
  sessionDistinctId = crypto.randomUUID();
  sentTimestamps = [];
  recentFingerprints.clear();
  capturedErrors = new WeakSet<object>();
}

function envString(key: string): string | undefined {
  const env = import.meta.env as Record<string, unknown>;
  const val = env[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function resolveSampleRate(explicit?: number): number {
  const rawRate = explicit ?? Number(envString("VITE_POSTHOG_SAMPLE_RATE") ?? "1");
  return Number.isFinite(rawRate) ? Math.min(1, Math.max(0, rawRate)) : 1;
}

function wrapBeforeSend(
  custom?: (event: PostHogExceptionEvent) => PostHogExceptionEvent | null,
): (event: PostHogExceptionEvent) => PostHogExceptionEvent | null {
  if (!custom) return sanitizePostHogEvent;
  return (ev: PostHogExceptionEvent) => {
    const transformed = custom(ev);
    return transformed ? sanitizePostHogEvent(transformed) : null;
  };
}

function resolveTargetEndpoint(options: InitPostHogOptions) {
  const production = options.production ?? import.meta.env.PROD;
  const rawKey = options.apiKey ?? envString("VITE_POSTHOG_KEY") ?? "";
  const apiKey = rawKey.trim();
  const validHost = validateHttpsHost(options.apiHost ?? envString("VITE_POSTHOG_HOST"));
  const enabled = production && PROJECT_KEY_PATTERN.test(apiKey) && validHost !== null;
  return {
    production,
    enabled,
    apiKey: enabled ? apiKey : "",
    apiHost: validHost ?? "https://us.i.posthog.com",
  };
}

function resolveRateOptions(options: InitPostHogOptions) {
  return {
    sampleRate: resolveSampleRate(options.sampleRate),
    maxEventsPerWindow: options.maxEventsPerWindow ?? 20,
    windowMs: options.windowMs ?? 60_000,
    dedupeWindowMs: options.dedupeWindowMs ?? 10_000,
  };
}

function buildActiveConfig(options: InitPostHogOptions): PostHogErrorTrackingConfig {
  const endpoint = resolveTargetEndpoint(options);
  const defaultEnv = endpoint.production ? "production" : "development";
  return {
    ...createDisabledConfig(),
    ...endpoint,
    ...resolveRateOptions(options),
    appVersion: options.appVersion ?? defaultAppVersion,
    environment: options.environment ?? defaultEnv,
    before_send: wrapBeforeSend(options.beforeSend),
  };
}

function onGlobalError(event: ErrorEvent) {
  const target: unknown = event.error ?? new Error(event.message || "Uncaught error");
  reportFrontendException(target, {
    category: "runtime",
    operation: "uncaught_error",
    errorCode: "UNCAUGHT_EXCEPTION",
    handled: false,
    mechanismType: "onuncaughtexception",
  });
}

function onGlobalRejection(event: PromiseRejectionEvent) {
  reportFrontendException(event.reason, {
    category: "runtime",
    operation: "unhandled_rejection",
    errorCode: "UNHANDLED_REJECTION",
    handled: false,
    mechanismType: "onunhandledrejection",
  });
}

function attachGlobalListeners(): () => void {
  window.addEventListener("error", onGlobalError);
  window.addEventListener("unhandledrejection", onGlobalRejection);
  return () => {
    window.removeEventListener("error", onGlobalError);
    window.removeEventListener("unhandledrejection", onGlobalRejection);
  };
}

export function initPostHogErrorTracking(options: InitPostHogOptions = {}): () => void {
  resetPostHogErrorTracking();
  try {
    activeConfig = buildActiveConfig(options);
    if (!activeConfig.enabled || typeof window === "undefined") return () => {};
    return attachGlobalListeners();
  } catch {
    activeConfig = createDisabledConfig();
    return () => {};
  }
}

function currentScreenCategory(explicit?: ScreenCategory): ScreenCategory {
  if (explicit && ALLOWED_SCREENS.has(explicit)) return explicit;
  try {
    const phase = useVault.getState().phase;
    return phase === "open" ? "workspace" : phase;
  } catch {
    return "loading";
  }
}

function consumeRateAndDedupe(fingerprint: string, now: number): boolean {
  const lastSeen = recentFingerprints.get(fingerprint);
  if (lastSeen !== undefined && now - lastSeen < activeConfig.dedupeWindowMs) return false;
  sentTimestamps = sentTimestamps.filter((ts) => now - ts < activeConfig.windowMs);
  if (sentTimestamps.length >= activeConfig.maxEventsPerWindow) return false;
  sentTimestamps.push(now);
  recentFingerprints.set(fingerprint, now);
  return true;
}

function markErrorSeen(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  if (capturedErrors.has(cause)) return true;
  capturedErrors.add(cause);
  return false;
}

function buildExceptionPayload(
  classified: NonNullable<ReturnType<typeof classifyFrontendError>>,
  frames: PostHogStackFrame[],
  screen: ScreenCategory,
  now: number,
): PostHogExceptionEvent {
  const fingerprint = `${classified.category}:${classified.operation}:${classified.errorCode}`;
  return {
    api_key: activeConfig.apiKey,
    event: "$exception",
    distinct_id: sessionDistinctId,
    timestamp: new Date(now).toISOString(),
    properties: {
      token: activeConfig.apiKey,
      distinct_id: sessionDistinctId,
      $lib: "veylo-posthog-error-tracking",
      $lib_version: activeConfig.appVersion,
      $release: activeConfig.appVersion,
      $process_person_profile: false,
      $geoip_disable: true,
      $exception_level: "error",
      $exception_type: classified.errorType,
      $exception_message: classified.errorCode,
      $exception_fingerprint: fingerprint,
      $exception_list: [
        {
          type: classified.errorType,
          value: classified.errorCode,
          mechanism: {
            handled: classified.handled,
            type: classified.mechanismType,
            synthetic: false,
          },
          ...(frames.length ? { stacktrace: { type: "raw", frames } } : {}),
        },
      ],
      app_version: activeConfig.appVersion,
      environment: activeConfig.environment,
      category: classified.category,
      operation: classified.operation,
      error_code: classified.errorCode,
      screen,
      handled: classified.handled,
      ...(classified.httpStatus !== undefined ? { http_status: classified.httpStatus } : {}),
    },
  };
}

async function sendPostHogPayload(payload: PostHogExceptionEvent) {
  try {
    await fetch(`${activeConfig.apiHost}/i/v0/e/?ip=0`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
      credentials: "omit",
      mode: "cors",
    });
  } catch {
    // Telemetry delivery failures must never disrupt vault or UI execution.
  }
}

function isSampledIn(sampleValue: number): boolean {
  return activeConfig.sampleRate > 0 && sampleValue < activeConfig.sampleRate;
}

function prepareSanitizedEvent(
  cause: unknown,
  context: ErrorCaptureContext | undefined,
  sampleValue: number,
): PostHogExceptionEvent | null {
  const stackInfo = sanitizeStackFrames(cause instanceof Error ? cause.stack : undefined);
  if (stackInfo.fromExtension || !isSampledIn(sampleValue)) return null;
  const classified = classifyFrontendError(cause, context);
  if (!classified) return null;
  const fingerprint = `${classified.category}:${classified.operation}:${classified.errorCode}`;
  const now = Date.now();
  if (!consumeRateAndDedupe(fingerprint, now)) return null;
  const rawEvent = buildExceptionPayload(
    classified,
    stackInfo.frames,
    currentScreenCategory(context?.screen),
    now,
  );
  return activeConfig.before_send(rawEvent);
}

export async function captureFrontendException(
  cause: unknown,
  context?: ErrorCaptureContext,
  sampleValue = Math.random(),
): Promise<PostHogExceptionEvent | null> {
  try {
    if (!activeConfig.enabled || markErrorSeen(cause)) return null;
    const sanitized = prepareSanitizedEvent(cause, context, sampleValue);
    if (!sanitized) return null;
    await sendPostHogPayload(sanitized);
    return sanitized;
  } catch {
    return null;
  }
}

export function reportFrontendException(cause: unknown, context?: ErrorCaptureContext) {
  captureFrontendException(cause, context).catch(() => {});
}
