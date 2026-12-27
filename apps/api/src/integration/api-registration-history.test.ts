import { expect, it, vi } from "vite-plus/test";
import { tokenHash } from "@veylo/auth";
import { type KeyHistoryHead } from "@veylo/shared/key-history";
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

it("reads one authenticated personal history page and rejects invalid cursors", async () => {
  const vaultId = bundle.vaults[0].id;
  const page = await sealKeyHistorySegment(
    await aes(random()),
    { kind: "personal", vaultId, keyVersion: 2, previous: null },
    new Map([[1, random()]]),
  );
  accounts.personalKeyHistory.mockResolvedValueOnce([page]);
  for (const generation of ["1", "2.5", "9007199254740992"]) {
    expect((await call(`/keys/history/${vaultId}/${generation}`)).status).toBe(400);
  }
  expect((await call("/keys/history/invalid/2")).status).toBe(400);
  expect(await result(await call(`/keys/history/${vaultId}/2`))).toEqual({
    status: 200,
    body: [page],
  });
  expect(accounts.personalKeyHistory).toHaveBeenCalledExactlyOnceWith(userId, vaultId, 2);
});

it("publishes only an authenticated first segment extending every legacy recovery key", async () => {
  const vault = bundle.vaults[0];
  const legacyRecovery = [1, 2, 3].map((keyVersion) => ({ keyVersion, recovery: vault.recovery }));
  const legacy = {
    ...bundle,
    vaults: [{ ...vault, keyVersion: 3, previous: [vault] }],
  };
  accounts.account.mockResolvedValue({ id: userId, bundle: legacy, bundleVersion: 1 });
  const toSegmented = async (
    keyVersion: number,
    versions: number[],
    previous: KeyHistoryHead | null = null,
  ) => {
    const retired = selectRetiredVersions(keyVersion, versions, previous);
    const history = await sealKeyHistorySegment(
      await aes(random()),
      { kind: "personal", vaultId: vault.id, keyVersion, previous },
      new Map(retired.map((generation) => [generation, random()])),
    );
    return {
      ...legacy,
      vaults: [
        {
          ...vault,
          keyVersion,
          previous: [],
          history,
          legacyRecovery: legacyRecovery.filter((entry) => versions.includes(entry.keyVersion)),
        },
      ],
    };
  };
  const migrated = await toSegmented(4, [1, 3]);
  const initial = migrated.vaults[0];
  const badDigest = {
    ...initial.history,
    head: { ...initial.history.head, digest: "A".repeat(43) },
  };
  for (const candidate of [
    await toSegmented(3, [1, 2]),
    await toSegmented(4, [1, 3], { keyVersion: 3, digest: "A".repeat(43) }),
    await toSegmented(4, [1, 2, 3]),
    { ...migrated, vaults: [{ ...initial, history: badDigest }] },
  ]) {
    expect(await result(await call("/keys", { bundle: candidate, baseVersion: 1 }))).toEqual({
      status: 400,
      body: { error: "VAULT_IDENTITY_MISMATCH" },
    });
  }
  expect(accounts.updateKeys).not.toHaveBeenCalled();
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 2 });
  expect((await call("/keys", { bundle: migrated, baseVersion: 1 })).status).toBe(200);
  accounts.account.mockResolvedValueOnce({ id: userId, bundle: migrated, bundleVersion: 2 });
  const next = await toSegmented(5, [1, 3], initial.history.head);
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 3 });
  expect((await call("/keys", { bundle: next, baseVersion: 2 })).status).toBe(200);
});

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

function selectRetiredVersions(
  keyVersion: number,
  versions: number[],
  previous: KeyHistoryHead | null,
) {
  return previous ? [keyVersion - 1] : versions;
}
