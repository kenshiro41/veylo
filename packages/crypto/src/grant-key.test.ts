import { expect, it } from "vite-plus/test";
import { PQ_REVIEW } from "@veylo/shared";
import { loadPqSuite } from "./grant-key";

it.skipIf(PQ_REVIEW)("rejects loading the PQ suite in ordinary mode", () => {
  expect(() => loadPqSuite()).toThrow("検証用の暗号スイートは無効です");
});

it.skipIf(!PQ_REVIEW)("loads the PQ suite in PQ review mode", async () => {
  await expect(loadPqSuite()).resolves.toHaveProperty("encapsulate");
});
