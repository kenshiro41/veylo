import {
  ALLOWED_CATEGORIES,
  ALLOWED_OPERATIONS,
  ALLOWED_ERROR_CODES,
  ALLOWED_SCREENS,
  ALLOWED_ERROR_TYPES,
} from "@/application/observability/error-tracking-allowlist.client";
import { isValidStackFrame } from "@/application/observability/error-tracking-stack.client";
import type {
  FrontendErrorCode,
  MechanismType,
  PostHogExceptionEntry,
  PostHogExceptionEvent,
  PostHogExceptionProperties,
} from "@/application/observability/error-tracking-types.client";

export {
  ALLOWED_CATEGORIES,
  ALLOWED_OPERATIONS,
  ALLOWED_ERROR_CODES,
  ALLOWED_SCREENS,
} from "@/application/observability/error-tracking-allowlist.client";
export { classifyFrontendError } from "@/application/observability/error-tracking-classify.client";
export {
  parseStackLine,
  sanitizeFilename,
  sanitizeFunctionName,
  sanitizeStackFrames,
} from "@/application/observability/error-tracking-stack.client";
export type {
  ErrorCategory,
  ErrorOperation,
  FrontendErrorCode,
  ScreenCategory,
  MechanismType,
  PostHogStackFrame,
  PostHogExceptionEntry,
  PostHogExceptionProperties,
  PostHogExceptionEvent,
  ErrorCaptureContext,
} from "@/application/observability/error-tracking-types.client";

const ALLOWED_MECHANISMS: ReadonlySet<string> = new Set<MechanismType>([
  "generic",
  "onuncaughtexception",
  "onunhandledrejection",
  "react_error_boundary",
]);

export const PROJECT_KEY_PATTERN = /^phc_[A-Za-z0-9_-]{8,128}$/;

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
