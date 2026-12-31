import { afterEach, expect, it, vi } from "vite-plus/test";
import { version as appVersion } from "../../../../package.json";
import {
  buildLogEntry,
  correlationId,
  logFailure,
  logOperation,
  operationForPath,
  resolveEnvironment,
  setObservabilitySampleRate,
} from "./log-failure";

afterEach(() => {
  setObservabilitySampleRate(0.05);
  vi.restoreAllMocks();
});

it("resolves environment from APP_ORIGIN and validates correlation IDs", () => {
  expect(resolveEnvironment("https://veylo.ken41.com")).toBe("production");
  expect(resolveEnvironment("http://localhost:4317")).toBe("development");
  expect(resolveEnvironment()).toBe("development");
  const validId = crypto.randomUUID();
  expect(correlationId(validId)).toBe(validId);
  expect(correlationId("not-a-uuid")).toMatch(/^[0-9a-f-]{36}$/i);
  expect(correlationId(null)).toMatch(/^[0-9a-f-]{36}$/i);
  expect(correlationId()).toMatch(/^[0-9a-f-]{36}$/i);
});

it("maps API paths and methods to fixed observability operations", () => {
  expect(operationForPath("/api/turnstile/verify", "POST")).toBe("turnstile_verify");
  expect(operationForPath("/api/auth/login/verify", "POST")).toBe("auth_verify");
  expect(operationForPath("/api/devices/recover/verify", "POST")).toBe("auth_verify");
  expect(operationForPath("/api/account/recovery-key/verify", "POST")).toBe("auth_verify");
  expect(operationForPath("/api/sync", "POST")).toBe("sync_push");
  expect(operationForPath("/api/sync", "GET")).toBe("sync_pull");
  expect(operationForPath("/api/sync/socket", "GET")).toBe("ws_connect");
  expect(operationForPath("/api/pages/123/socket", "GET")).toBe("ws_connect");
  expect(operationForPath("/api/keys", "GET")).toBe("api_request");
});

it("builds and logs structured failure entries with default and explicit operations", () => {
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const cid = crypto.randomUUID();
  const entry = logFailure("API_REQUEST_FAILED", {
    appOrigin: "https://veylo.ken41.com",
    correlationId: cid,
    status: 500,
    durationMs: 14.6,
    d1Writes: 1,
    reconnect: false,
  });
  expect(entry).toStrictEqual({
    level: "error",
    operation: "api_request",
    error_code: "API_REQUEST_FAILED",
    app_version: appVersion,
    environment: "production",
    correlation_id: cid,
    status: 500,
    duration_ms: 15,
    d1_writes: 1,
    reconnect: false,
  });
  expect(JSON.parse(String(errSpy.mock.calls[0]?.[0]))).toStrictEqual(entry);
  const minimal = logFailure("WS_SYNC_FAILED");
  expect(minimal.operation).toBe("ws_push");
  expect(minimal.error_code).toBe("WS_SYNC_FAILED");
  expect(minimal.environment).toBe("development");
  expect(buildLogEntry("info", "sync_pull", null)).toMatchObject({
    level: "info",
    operation: "sync_pull",
    error_code: null,
    app_version: appVersion,
  });
});

it("samples normal operation logs while always recording error and conflict operations", () => {
  const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  setObservabilitySampleRate(0.1);
  expect(
    logOperation("sync_pull", null, { status: 200, durationMs: 5, d1Writes: 0 }, 0.5),
  ).toBeNull();
  expect(infoSpy).not.toHaveBeenCalled();

  const sampled = logOperation(
    "sync_push",
    null,
    { appOrigin: "https://veylo.ken41.com", status: 200, durationMs: 12, d1Writes: 1 },
    0.05,
  );
  expect(sampled).toMatchObject({
    level: "info",
    operation: "sync_push",
    error_code: null,
    environment: "production",
    status: 200,
    duration_ms: 12,
    d1_writes: 1,
  });
  expect(infoSpy).toHaveBeenCalledTimes(1);

  setObservabilitySampleRate(0);
  expect(logOperation("ws_connect", null)).toBeNull();
  const conflict = logOperation("sync_push", "SYNC_CONFLICT", { status: 409, d1Writes: 0 });
  expect(conflict).toMatchObject({
    level: "warn",
    operation: "sync_push",
    error_code: "SYNC_CONFLICT",
    status: 409,
    d1_writes: 0,
  });
  expect(infoSpy).toHaveBeenCalledTimes(2);
});
