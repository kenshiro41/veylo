import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { registerServiceWorker } from "@/application/lifecycle/browser-lifecycle.client";
import {
  captureFrontendException,
  classifyFrontendError,
  getPostHogConfig,
  initPostHogErrorTracking,
  parseStackLine,
  resetPostHogErrorTracking,
  sanitizeFilename,
  sanitizeFunctionName,
  sanitizePostHogEvent,
  sanitizeStackFrames,
} from "@/application/observability/error-tracking.client";
import { useVault } from "@/application/vault-state.client";
import { AppErrorBoundary } from "@/ui/error-boundary.client";
import { ApiError } from "@veylo/api-client";
import { isRecord } from "@veylo/shared";
import { version as appVersion } from "../../../../../package.json";

let fetchMock: ReturnType<typeof vi.fn>;
let sentBodies: string[] = [];
let cleanup: (() => void) | undefined;
let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  resetPostHogErrorTracking();
  sentBodies = [];
  fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body === "string") sentBodies.push(init.body);
    return new Response(JSON.stringify({ status: 1 }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  useVault.setState({ phase: "open" });
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  if (root) {
    flushSync(() => root?.unmount());
    root = undefined;
  }
  container?.remove();
  container = undefined;
  resetPostHogErrorTracking();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function sentJson(index: number): unknown {
  return JSON.parse(sentBodies[index] ?? "{}");
}

function sentCodes(): string[][] {
  return sentBodies.map((body) => {
    const parsed: unknown = JSON.parse(body);
    const props = isRecord(parsed) && isRecord(parsed.properties) ? parsed.properties : {};
    return [
      typeof props.category === "string" ? props.category : "",
      typeof props.operation === "string" ? props.operation : "",
      typeof props.error_code === "string" ? props.error_code : "",
    ];
  });
}

it("enables PostHog Error Tracking only in production with a valid project key and disables Session Replay and Autocapture", () => {
  cleanup = initPostHogErrorTracking({
    production: false,
    apiKey: "phc_valid_project_key_12345",
  });
  expect(getPostHogConfig().enabled).toBe(false);
  cleanup();

  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phx_personal_secret_key_should_never_be_accepted",
  });
  expect(getPostHogConfig().enabled).toBe(false);
  cleanup();

  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    apiHost: "http://insecure.example.com",
  });
  expect(getPostHogConfig().enabled).toBe(false);
  cleanup();

  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    apiHost: "https://eu.i.posthog.com/",
  });
  const config = getPostHogConfig();
  expect(config.enabled).toBe(true);
  expect(config.apiHost).toBe("https://eu.i.posthog.com");
  expect(config.appVersion).toBe(appVersion);
  expect(config.environment).toBe("production");
  expect(config.autocapture).toBe(false);
  expect(config.capture_pageview).toBe(false);
  expect(config.capture_pageleave).toBe(false);
  expect(config.disable_session_recording).toBe(true);
  expect(config.disable_surveys).toBe(true);
  expect(config.disable_persistence).toBe(true);
  expect(config.disable_external_dependency_loading).toBe(true);
  expect(config.person_profiles).toBe("never");
  expect(config.capture_exceptions).toEqual({
    capture_unhandled_errors: true,
    capture_unhandled_rejections: true,
    capture_console_errors: false,
  });
});

it("captures uncaught errors and unhandled rejections with version and environment", async () => {
  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    dedupeWindowMs: 0,
  });

  const uncaught = new Error("Confidential note title: Project Chimera");
  uncaught.stack =
    "Error: Confidential note title: Project Chimera\n    at renderWorkspace (https://veylo.ken41.com/assets/index-AbCd1234.js?token=secret#approve-device=123:42:17)";
  window.dispatchEvent(new ErrorEvent("error", { error: uncaught, message: uncaught.message }));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

  const rejectionEvent = Object.assign(new Event("unhandledrejection"), {
    reason: new TypeError("Unhandled async failure with secret recovery key"),
  });
  window.dispatchEvent(rejectionEvent);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  expect(sentJson(0)).toMatchObject({
    properties: {
      app_version: appVersion,
      $release: appVersion,
      environment: "production",
      category: "runtime",
      operation: "uncaught_error",
      error_code: "UNCAUGHT_EXCEPTION",
      screen: "workspace",
      handled: false,
      $process_person_profile: false,
      $geoip_disable: true,
      $exception_list: [
        {
          type: "Error",
          value: "UNCAUGHT_EXCEPTION",
          mechanism: { handled: false, type: "onuncaughtexception", synthetic: false },
          stacktrace: {
            type: "raw",
            frames: [
              {
                platform: "web:javascript",
                filename: "/assets/index-AbCd1234.js",
                function: "renderWorkspace",
                lineno: 42,
                colno: 17,
                in_app: true,
              },
            ],
          },
        },
      ],
    },
  });
  expect(sentJson(1)).toMatchObject({
    properties: {
      app_version: appVersion,
      environment: "production",
      category: "runtime",
      operation: "unhandled_rejection",
      error_code: "UNHANDLED_REJECTION",
      handled: false,
    },
  });
});

it("captures React Error Boundary crashes without leaking decrypted DOM text", async () => {
  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    dedupeWindowMs: 0,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  let shouldThrow = true;
  const resetSpy = vi.fn(() => {
    shouldThrow = false;
  });
  function BrokenComponent() {
    if (shouldThrow) throw new Error("Render crash with decrypted note body");
    return createElement("div", { className: "recovered" }, "復帰完了");
  }
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    flushSync(() =>
      root?.render(
        createElement(AppErrorBoundary, { onReset: resetSpy }, createElement(BrokenComponent)),
      ),
    );
  } finally {
    consoleError.mockRestore();
  }
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(container.textContent).toContain("画面の表示中に問題が発生しました");
  expect(container.textContent).not.toContain("decrypted note body");
  flushSync(() => container?.querySelector("button")?.click());
  expect(resetSpy).toHaveBeenCalledOnce();
  expect(sentJson(0)).toMatchObject({
    properties: {
      app_version: appVersion,
      environment: "production",
      category: "react_boundary",
      operation: "react_render",
      error_code: "REACT_ERROR_BOUNDARY",
      handled: false,
    },
  });
});

it("classifies IndexedDB, Crypto, Service Worker, and Sync errors with fixed safe codes", async () => {
  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    dedupeWindowMs: 0,
  });

  await captureFrontendException(new DOMException("Disk full for note", "QuotaExceededError"));
  await captureFrontendException(new DOMException("Tx aborted", "TransactionInactiveError"));
  await captureFrontendException(new Error("Custom backup error"), {
    category: "indexeddb",
    operation: "backup_export",
  });
  await captureFrontendException(new Error("Custom restore error"), {
    category: "indexeddb",
    operation: "backup_restore",
  });
  await captureFrontendException(new DOMException("GCM tag mismatch", "OperationError"));
  await captureFrontendException(
    new Error(
      "認証できない更新を隔離しました。正常な内容と未送信の編集は保持しています。所有者に確認してください",
    ),
  );
  await captureFrontendException(new Error("鍵バージョンの巻き戻しを検出しました"));
  await captureFrontendException(new Error("鍵データの差し替えを検出しました"));
  await captureFrontendException(new Error("CRDT の識別情報が一致しません"));
  await captureFrontendException(new Error("認証できないページ一覧の更新を隔離しました"));

  const swReport = vi.fn();
  const originalSw = navigator.serviceWorker;
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      register: vi.fn(async () => {
        throw new Error("Failed to register /sw.js with secret query");
      }),
    },
  });
  try {
    registerServiceWorker(swReport);
    await vi.waitFor(() => expect(swReport).toHaveBeenCalledOnce());
  } finally {
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: originalSw });
  }

  await captureFrontendException(new ApiError(503, { error: "REQUEST_FAILED" }));
  await captureFrontendException(new ApiError(409, { error: "SYNC_ROLLBACK" }));
  await captureFrontendException(new ApiError(409, { error: "MUTATION_REUSE" }));
  await captureFrontendException(new ApiError(422, { error: "KEY_REFRESH_REQUIRED" }));
  await captureFrontendException(new Error("ページ同期のカーソルが一致しません"));
  await captureFrontendException(new Error("WebSocket の応答が不正です"));
  await captureFrontendException(new Error("WebSocket の同期がタイムアウトしました"));
  await captureFrontendException(new Error("添付データの差し替えを検出しました"));

  expect(sentCodes()).toEqual([
    ["indexeddb", "idb_save", "IDB_QUOTA_EXCEEDED"],
    ["indexeddb", "idb_save", "IDB_TRANSACTION_FAILED"],
    ["indexeddb", "backup_export", "BACKUP_EXPORT_FAILED"],
    ["indexeddb", "backup_restore", "BACKUP_RESTORE_FAILED"],
    ["crypto", "crypto_decrypt", "CRYPTO_OPERATION_FAILED"],
    ["crypto", "crypto_decrypt", "CRYPTO_UNAUTHENTICATED_ITEM"],
    ["crypto", "crypto_verify", "CRYPTO_KEY_ROLLBACK_DETECTED"],
    ["crypto", "crypto_verify", "CRYPTO_KEY_TAMPER_DETECTED"],
    ["crypto", "crypto_verify", "CRYPTO_INVALID_PAGE_PAYLOAD"],
    ["crypto", "crypto_decrypt", "CRYPTO_UNAUTHENTICATED_NAVIGATION"],
    ["service_worker", "sw_register", "SW_REGISTER_FAILED"],
    ["sync", "sync_pull", "SYNC_HTTP_5XX"],
    ["sync", "sync_pull", "SYNC_ROLLBACK"],
    ["sync", "sync_pull", "SYNC_MUTATION_REUSE"],
    ["sync", "sync_pull", "SYNC_KEY_REFRESH_REQUIRED"],
    ["sync", "sync_stream", "SYNC_CURSOR_MISMATCH"],
    ["sync", "sync_ws", "SYNC_WS_PROTOCOL_ERROR"],
    ["sync", "sync_ws", "SYNC_WS_TIMEOUT"],
    ["sync", "sync_push", "SYNC_ATTACHMENT_TAMPER_DETECTED"],
  ]);
});

it("strips all sensitive data from exception payloads", async () => {
  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    dedupeWindowMs: 0,
  });

  const secrets = [
    "極秘メモタイトル_2026",
    "平文の本文とパスワード: SuperSecretMasterPass!12345",
    "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE",
    "veylo_session=9f8e7d6c5b4a3210secretcookie",
    "11111111-2222-4333-8444-555555555555",
    "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    "#invite=99999999-8888-4777-8666-555555555555.secretInviteTokenValue",
    "#approve-device=77777777-6666-4555-8444-333333333333.fingerprintSecret",
    "eyJ2IjoxLCJpdiI6ImFiY2RlZmdoaWprbG1ub3AiLCJkYXRhIjoic2VjcmV0Y2lwaGVydGV4dCJ9",
  ];

  const leakedError = new Error(`Failed: ${secrets.join(" | ")}`);
  leakedError.stack = [
    `Error: ${leakedError.message}`,
    `    at VaultPages.saveItem (https://veylo.ken41.com/${secrets[4]}/pages/${secrets[5]}?token=${secrets[3]}${secrets[6]}:88:12)`,
    `    at async https://veylo.ken41.com/assets/app-bundle.js?secret=${secrets[2]}${secrets[7]}:140:25`,
  ].join("\n");

  const captured = await captureFrontendException(leakedError, {
    category: "indexeddb",
    operation: "idb_save",
  });
  expect(fetchMock).toHaveBeenCalledOnce();
  const rawPayload = sentBodies[0] ?? "";
  for (const secretValue of secrets) expect(rawPayload).not.toContain(secretValue);
  expect(captured).toMatchObject({
    properties: {
      $exception_message: "IDB_STORAGE_FAILED",
      $exception_list: [
        {
          value: "IDB_STORAGE_FAILED",
          stacktrace: {
            type: "raw",
            frames: [
              {
                platform: "web:javascript",
                filename: "/assets/app-bundle.js",
                function: "anonymous",
                lineno: 140,
                colno: 25,
                in_app: true,
              },
            ],
          },
        },
      ],
    },
  });
  if (captured) expect(sanitizePostHogEvent({ ...captured, api_key: "invalid_key" })).toBeNull();
});

it("ignores browser extension exceptions, user cancellations, and locked/offline guards", async () => {
  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    dedupeWindowMs: 0,
  });

  const extError = new Error("Extension injected script error");
  extError.stack =
    "Error: Extension injected script error\n    at chrome-extension://abcdefghijklmnop/content.js:10:5";
  expect(await captureFrontendException(extError)).toBeNull();
  expect(
    await captureFrontendException(new DOMException("User cancelled passkey", "NotAllowedError")),
  ).toBeNull();
  expect(await captureFrontendException(new Error("保管庫はロックされています"))).toBeNull();
  expect(
    await captureFrontendException(new ApiError(401, { error: "SESSION_EXPIRED" })),
  ).toBeNull();
  expect(
    await captureFrontendException(new ApiError(403, { error: "TURNSTILE_REQUIRED" })),
  ).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("enforces sampling, deduplication, rate limits, and network failure isolation", async () => {
  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    sampleRate: 0.5,
    maxEventsPerWindow: 2,
    windowMs: 60_000,
    dedupeWindowMs: 10_000,
  });

  expect(
    await captureFrontendException(new DOMException("Decrypt 1", "OperationError"), undefined, 0.8),
  ).toBeNull();
  expect(
    await captureFrontendException(new DOMException("Decrypt 2", "OperationError"), undefined, 0.1),
  ).not.toBeNull();
  expect(
    await captureFrontendException(new DOMException("Decrypt 3", "OperationError"), undefined, 0.1),
  ).toBeNull();
  expect(
    await captureFrontendException(
      new DOMException("Quota 1", "QuotaExceededError"),
      undefined,
      0.1,
    ),
  ).not.toBeNull();
  expect(
    await captureFrontendException(new ApiError(500, { error: "REQUEST_FAILED" }), undefined, 0.1),
  ).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(2);

  fetchMock.mockRejectedValue(new TypeError("NetworkError"));
  cleanup();
  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    dedupeWindowMs: 0,
  });
  await expect(
    captureFrontendException(new DOMException("Crypto error", "OperationError")),
  ).resolves.toMatchObject({ event: "$exception" });
});

it("validates stack parser, filename sanitizer, and before_send allowlist directly", () => {
  expect(sanitizeFilename("https://veylo.ken41.com/assets/index-123.js?foo=bar#baz")).toBe(
    "/assets/index-123.js",
  );
  expect(sanitizeFilename("chrome-extension://abc/content.js")).toBeNull();
  expect(sanitizeFilename("blob:https://veylo.ken41.com/123")).toBeNull();
  expect(
    sanitizeFilename("https://veylo.ken41.com/11111111-2222-4333-8444-555555555555.js"),
  ).toBeNull();
  expect(sanitizeFunctionName("async Object.pullChanges")).toBe("pullChanges");
  expect(sanitizeFunctionName("fn with spaces")).toBe("anonymous");
  expect(parseStackLine("pullChanges@https://veylo.ken41.com/assets/sync.js:12:34")).toEqual({
    platform: "web:javascript",
    filename: "/assets/sync.js",
    function: "pullChanges",
    lineno: 12,
    colno: 34,
    in_app: true,
  });
  expect(sanitizeStackFrames(null)).toEqual({ frames: [], fromExtension: false });
  expect(classifyFrontendError(new ApiError(403, { error: "DEVICE_KEY_MISMATCH" }))).toMatchObject({
    category: "crypto",
    errorCode: "CRYPTO_KEY_TAMPER_DETECTED",
  });
  expect(classifyFrontendError(new ApiError(409, {}))).toMatchObject({
    category: "sync",
    errorCode: "SYNC_CONFLICT",
  });
});

it("classifies non-JSON or empty 502/503 ApiError as SYNC_HTTP_5XX and ignores 401", async () => {
  cleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    dedupeWindowMs: 0,
  });

  expect(classifyFrontendError(new ApiError(401, null))).toBeNull();
  expect(classifyFrontendError(new ApiError(502, null))).toMatchObject({
    category: "sync",
    operation: "sync_pull",
    errorCode: "SYNC_HTTP_5XX",
    httpStatus: 502,
  });
  expect(classifyFrontendError(new ApiError(503, null))).toMatchObject({
    category: "sync",
    operation: "sync_pull",
    errorCode: "SYNC_HTTP_5XX",
    httpStatus: 503,
  });

  expect(await captureFrontendException(new ApiError(401, null))).toBeNull();
  await captureFrontendException(new ApiError(502, null));
  await captureFrontendException(new ApiError(503, null));
  expect(sentCodes()).toEqual([
    ["sync", "sync_pull", "SYNC_HTTP_5XX"],
    ["sync", "sync_pull", "SYNC_HTTP_5XX"],
  ]);
});
