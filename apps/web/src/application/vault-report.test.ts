import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { resetPostHogErrorTracking } from "@/application/observability/error-tracking.client";
import { report, useVault } from "@/application/vault.client";

beforeEach(() => {
  resetPostHogErrorTracking();
  useVault.reset({ phase: "open" });
});

afterEach(() => {
  useVault.reset();
  resetPostHogErrorTracking();
});

it("shows a retry message when the browser cancels the WebAuthn ceremony", () => {
  report(new Error("Authentication timed out", { cause: new DOMException("", "NotAllowedError") }));
  expect(useVault.getState().error).toContain("パスキーを選び直して再試行してください");
});
