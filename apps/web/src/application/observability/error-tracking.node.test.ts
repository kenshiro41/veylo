import { expect, it } from "vite-plus/test";
import { classifyFrontendError } from "@/application/observability/error-tracking-classify.client";
import {
  parseStackLine,
  sanitizeFilename,
  sanitizeFunctionName,
  sanitizeStackFrames,
} from "@/application/observability/error-tracking-stack.client";
import { ApiError } from "@veylo/api-client";

it("sanitizes stack frames, filenames, and function names", () => {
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
  expect(parseStackLine("pullChanges@https://veylo.ken41.com/assets/sync.js:12:34")).toStrictEqual({
    platform: "web:javascript",
    filename: "/assets/sync.js",
    function: "pullChanges",
    lineno: 12,
    colno: 34,
    in_app: true,
  });
  expect(sanitizeStackFrames(null)).toStrictEqual({ frames: [], fromExtension: false });
});

it("classifies key mismatch and sync conflict", () => {
  expect(classifyFrontendError(new ApiError(403, { error: "DEVICE_KEY_MISMATCH" }))).toMatchObject({
    category: "crypto",
    errorCode: "CRYPTO_KEY_TAMPER_DETECTED",
  });
  expect(classifyFrontendError(new ApiError(409, {}))).toMatchObject({
    category: "sync",
    errorCode: "SYNC_CONFLICT",
  });
  expect(
    classifyFrontendError(new Error("パスキー解除から旧形式への変更を拒否しました")),
  ).toMatchObject({
    category: "crypto",
    errorCode: "CRYPTO_KEY_ROLLBACK_DETECTED",
  });
});
