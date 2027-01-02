import { expect, it } from "vite-plus/test";
import { errorMessage } from "@/application/vault-error.client";
import { ApiError } from "@veylo/api-client";

it("explains that PQ registration and migration are temporarily paused", () => {
  expect(errorMessage(new ApiError(503, { error: "CRYPTO_ROLLOUT_PAUSED" }))).toBe(
    "暗号方式の登録・移行を一時停止しています。時間をおいて再試行してください。",
  );
});
