import { expect, it, vi } from "vite-plus/test";
import { tokenHash } from "@veylo/auth";
import { sealKeyHistorySegment } from "../../../../packages/crypto/src/key-history";
import { aes, random } from "../../../../packages/crypto/src/primitives";
import {
  accounts,
  authLimit,
  bundle,
  call,
  rateLimit,
  registerFixtureHooks,
  result,
  userId,
} from "./api.fixture";

vi.mock("@veylo/db", async () => {
  const { accounts: accountMocks, items } = await import("./api-mocks");
  return {
    D1AccountRepository: function () {
      return accountMocks;
    },
    D1ItemRepository: function () {
      return items;
    },
  };
});

registerFixtureHooks();

it("requires human clearance and a registration cookie for every history page", async () => {
  const path = "/auth/register/history";
  const headers = { Cookie: "veylo_challenge=registration-token" };
  const segment = await sealKeyHistorySegment(
    await aes(random()),
    { kind: "personal", vaultId: bundle.vaults[0].id, keyVersion: 2, previous: null },
    new Map([[1, random()]]),
  );
  const body = { bundleId: userId, segments: [segment] };
  expect((await call(path, body, "POST", headers, false)).status).toBe(403);
  expect(await result(await call(path, body))).toEqual({
    status: 400,
    body: { error: "CHALLENGE_MISSING" },
  });
  for (const segments of [
    [],
    Array.from({ length: 33 }, () => segment),
    [{ ...segment, head: { ...segment.head, digest: "A".repeat(43) } }],
  ]) {
    expect((await call(path, { ...body, segments }, "POST", headers)).status).toBe(400);
  }
  rateLimit.mockResolvedValueOnce({ success: false });
  expect((await call(path, body, "POST", headers)).status).toBe(429);
  expect(accounts.stageRegistrationHistory).not.toHaveBeenCalled();
  expect(authLimit).not.toHaveBeenCalled();
  accounts.stageRegistrationHistory.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await result(await call(path, body, "POST", headers))).toEqual({
    status: 200,
    body: { ok: true },
  });
  expect(accounts.stageRegistrationHistory).toHaveBeenCalledExactlyOnceWith(
    userId,
    await tokenHash("registration-token"),
    [segment],
  );
  expect(await result(await call(path, body, "POST", headers))).toEqual({
    status: 409,
    body: { error: "KEY_HISTORY_REGISTRATION_CONFLICT" },
  });
});
