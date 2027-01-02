import { expect, it } from "vitest";
import { PQ_REVIEW } from "@veylo/shared";
import type { Env } from "../context";
import {
  CryptoRollout,
  isCryptoRolloutAllowed,
  PRODUCTION_CRYPTO_ROLLOUT_ENABLED,
  requireCryptoRollout,
} from "./crypto-rollout";

it("keeps production PQ enrollment paused until the rollout scalar is enabled", () => {
  expect(PRODUCTION_CRYPTO_ROLLOUT_ENABLED).toBe(false);
  expect(isCryptoRolloutAllowed("https://veylo.ken41.com")).toBe(false);
  expect(
    new CryptoRollout(undefined, { APP_ORIGIN: "https://veylo.ken41.com" }).fetch().status,
  ).toBe(503);
});

it("allows only the exact production origin when the separate rollout scalar is enabled", () => {
  expect(isCryptoRolloutAllowed("https://veylo.ken41.com", true)).toBe(true);
  for (const origin of [
    "http://veylo.ken41.com",
    "https://veylo.ken41.com/",
    "https://veylo.ken41.com.attacker.example",
    "https://sub.veylo.ken41.com",
  ]) {
    expect(isCryptoRolloutAllowed(origin, true)).toBe(false);
  }
});

it.runIf(PQ_REVIEW)("retains local PQ rollout admission", () => {
  expect(new CryptoRollout(undefined, { APP_ORIGIN: "http://localhost:4317" }).fetch().status).toBe(
    204,
  );
});

it("fails closed when the admission service is missing", async () => {
  const env: Pick<Env, "CRYPTO_ROLLOUT"> = { CRYPTO_ROLLOUT: undefined };
  await expect(requireCryptoRollout(env)).rejects.toMatchObject({
    status: 503,
    message: "CRYPTO_ROLLOUT_PAUSED",
  });
});

it("fails closed when the admission service is paused", async () => {
  const gated: Pick<Env, "CRYPTO_ROLLOUT"> = {
    CRYPTO_ROLLOUT: {
      idFromName: () => "suite-2",
      get: () => ({ fetch: async () => ({ status: 503 }) }),
    },
  };
  await expect(requireCryptoRollout(gated)).rejects.toMatchObject({
    status: 503,
    message: "CRYPTO_ROLLOUT_PAUSED",
  });
});

it("fails closed when the admission service is unavailable", async () => {
  const gated: Pick<Env, "CRYPTO_ROLLOUT"> = {
    CRYPTO_ROLLOUT: {
      idFromName: () => "suite-2",
      get: () => ({ fetch: async () => Promise.reject(new Error("unavailable")) }),
    },
  };
  await expect(requireCryptoRollout(gated)).rejects.toMatchObject({
    status: 503,
    message: "CRYPTO_ROLLOUT_PAUSED",
  });
});
