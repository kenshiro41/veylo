import { vi, expect, it } from "vite-plus/test";
vi.mock("@veylo/db", async () => {
  const { accounts, items } = await import("./api-mocks");
  return {
    D1AccountRepository: function () {
      return accounts;
    },
    D1ItemRepository: function () {
      return items;
    },
  };
});
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);
import { REAUTH_LIFETIME } from "../../../../packages/auth/src/index"; // Mock only external persistence and the authenticator; exercise real routing, schemas and hashing.
import { encryptedItem } from "../../../../tests/fixtures/encrypted";
import {
  registerFixtureHooks,
  accounts,
  items,
  bundle,
  userId,
  deviceId,
  session,
  call,
  result,
  generateDeviceKeyPair,
  wrapVaultAccessKeyForDevice,
} from "./api.fixture";
registerFixtureHooks();
it("returns only the current account's keys, devices, and sessions", async () => {
  accounts.listDevices.mockResolvedValue([{ id: deviceId }]);
  accounts.listSessions.mockResolvedValue([{ deviceId }]);
  expect(await result(await call("/keys"))).toStrictEqual({
    status: 200,
    body: { bundle, version: 1 },
  });
  expect(await result(await call("/devices"))).toStrictEqual({
    status: 200,
    body: [{ id: deviceId }],
  });
  expect(await result(await call("/sessions"))).toStrictEqual({
    status: 200,
    body: [{ deviceId }],
  });
  expect(accounts.listDevices).toHaveBeenCalledWith(userId);
  expect(accounts.listSessions).toHaveBeenCalledWith(userId);
});
it("requires recent authentication for key and device changes at the exact expiry boundary", async () => {
  const now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    accounts.session.mockResolvedValue({
      session: { ...session, reauthAt: now - REAUTH_LIFETIME },
      device: { status: "approved" },
    });
    for (const [path, body] of [
      ["/keys", { bundle, baseVersion: 1 }],
      ["/sessions/revoke", {}],
      [`/sessions/${crypto.randomUUID()}/revoke`, {}],
      [`/devices/${deviceId}/approve`, {}],
      [`/devices/${deviceId}/revoke`, {}],
    ] as const) {
      expect(await result(await call(path, body))).toStrictEqual({
        status: 403,
        body: { error: "REAUTH_REQUIRED" },
      });
    }
    accounts.session.mockResolvedValue({
      session: { ...session, reauthAt: now - REAUTH_LIFETIME + 1 },
      device: { status: "approved" },
    });
    accounts.changeDevice.mockResolvedValue(true);
    expect((await call(`/devices/${deviceId}/revoke`, {})).status).toBe(200);
  } finally {
    clock.mockRestore();
  }
});
it("applies approve, reject, and revoke only to owned devices and validates parameters", async () => {
  accounts.changeDevice.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await result(await call(`/devices/${deviceId}/revoke`, {}))).toStrictEqual({
    status: 200,
    body: { ok: true },
  });
  expect(accounts.changeDevice).toHaveBeenCalledWith(userId, deviceId, "revoke", false);
  expect((await call(`/devices/${deviceId}/revoke`, {})).status).toBe(404);

  accounts.rejectDevice.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await result(await call(`/devices/${deviceId}/reject`, {}))).toStrictEqual({
    status: 200,
    body: { ok: true },
  });
  expect(accounts.rejectDevice).toHaveBeenCalledWith(userId, deviceId);
  expect((await call(`/devices/${deviceId}/reject`, {})).status).toBe(404);

  const approver = await generateDeviceKeyPair(deviceId);
  const pendingId = crypto.randomUUID();
  const pending = await generateDeviceKeyPair(pendingId);
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: new Uint8Array(32).fill(7),
    userId,
    approverDeviceId: deviceId,
    approverSignKey: approver.signPrivateKey,
    approverSignPublicKey: approver.signPublicKey,
    targetDeviceId: pendingId,
    targetSignPublicKey: pending.signPublicKey,
    targetEncryptPublicKey: pending.encryptPublicKey,
    accessKeyVersion: 1,
  });
  const approvePayload = {
    targetKeyFingerprint: pending.fingerprint,
    expectedAccessKeyVersion: 1,
    grant,
  };
  expect((await call(`/devices/${pendingId}/approve`, {})).status).toBe(400);
  accounts.deviceById
    .mockResolvedValueOnce({
      id: pendingId,
      userId,
      status: "pending",
      signPublicKey: null,
      encryptPublicKey: null,
      keyFingerprint: null,
    })
    .mockResolvedValueOnce({
      id: pendingId,
      userId,
      status: "pending",
      signPublicKey: pending.signPublicKey,
      encryptPublicKey: pending.encryptPublicKey,
      keyFingerprint: pending.fingerprint,
    })
    .mockResolvedValueOnce({
      id: deviceId,
      userId,
      status: "approved",
      signPublicKey: approver.signPublicKey,
      encryptPublicKey: approver.encryptPublicKey,
      keyFingerprint: approver.fingerprint,
    })
    .mockResolvedValueOnce(undefined);
  expect((await call(`/devices/${pendingId}/approve`, approvePayload)).status).toBe(403);
  accounts.approveDevice.mockResolvedValueOnce(true);
  expect(await result(await call(`/devices/${pendingId}/approve`, approvePayload))).toStrictEqual({
    status: 200,
    body: { ok: true },
  });
  expect(accounts.approveDevice).toHaveBeenCalledWith(userId, pendingId, {
    approverDeviceId: deviceId,
    targetKeyFingerprint: pending.fingerprint,
    expectedAccessKeyVersion: 1,
    grant,
  });
  expect((await call(`/devices/${pendingId}/approve`, approvePayload)).status).toBe(404);
  expect((await call("/devices/invalid/revoke", {})).status).toBe(400);
  expect((await call(`/devices/${deviceId}/other`, {})).status).toBe(400);
});
it("accepts compatible key updates and a single-version rotation, rejecting stale compare-and-swap", async () => {
  accounts.updateKeys
    .mockResolvedValueOnce({ bundleVersion: 2 })
    .mockResolvedValueOnce({ bundleVersion: 2 })
    .mockImplementationOnce(async () => {});
  expect(await result(await call("/keys", { bundle, baseVersion: 1 }))).toStrictEqual({
    status: 200,
    body: { version: 2 },
  });
  const rotated = {
    ...bundle,
    vaults: bundle.vaults.map((v) => ({
      ...v,
      keyVersion: v.keyVersion + 1,
      previous: [
        ...v.previous,
        { keyVersion: v.keyVersion, master: v.master, recovery: v.recovery },
      ],
    })),
  };
  expect((await call("/keys", { bundle: rotated, baseVersion: 1 })).status).toBe(200);
  expect((await call("/keys", { bundle, baseVersion: 1 })).status).toBe(409);
  expect((await call("/keys", { bundle, baseVersion: 2 })).status).toBe(409);
  expect(
    await result(
      await call("/keys", { bundle: { ...bundle, id: crypto.randomUUID() }, baseVersion: 2 }),
    ),
  ).toStrictEqual({ status: 409, body: { error: "KEY_CONFLICT" } });
  accounts.account.mockImplementationOnce(async () => {});
  expect((await call("/keys", { bundle, baseVersion: 1 })).status).toBe(409);
});
it.for([
  {
    kind: "account",
    mutate: (changed: typeof bundle) => {
      changed.id = crypto.randomUUID();
    },
  },
  {
    kind: "vault-id",
    mutate: (changed: typeof bundle) => {
      changed.vaults[0].id = crypto.randomUUID();
    },
  },
  {
    kind: "vault-kind",
    mutate: (changed: typeof bundle) => {
      const [first, second] = changed.vaults.toReversed();
      first.kind = "notes";
      second.kind = "passwords";
      changed.vaults = [first, second];
    },
  },
  {
    kind: "missing-vault",
    mutate: (changed: typeof bundle) => {
      changed.vaults.pop();
    },
  },
  {
    kind: "history-loss",
    mutate: (changed: typeof bundle) => {
      changed.vaults = changed.vaults.map((v) => ({ ...v, keyVersion: 2, previous: [] }));
      accounts.account.mockResolvedValueOnce({
        bundle: {
          ...bundle,
          vaults: bundle.vaults.map((v) => ({
            ...v,
            keyVersion: 2,
            previous: [{ keyVersion: 1, master: v.master, recovery: v.recovery }],
          })),
        },
        bundleVersion: 1,
      });
    },
  },
])("rejects a key update that changes $kind", async ({ mutate }) => {
  const changed = structuredClone(bundle);
  mutate(changed);
  expect(await result(await call("/keys", { bundle: changed, baseVersion: 1 }))).toStrictEqual({
    status: 400,
    body: { error: "VAULT_IDENTITY_MISMATCH" },
  });
  expect(accounts.updateKeys).not.toHaveBeenCalled();
});
it("rejects skipping a vault key version even when its old key and the other vault are retained", async () => {
  const [vault, ...unchangedVaults] = bundle.vaults;
  const jumped = {
    ...vault,
    keyVersion: vault.keyVersion + 2,
    previous: [
      ...vault.previous,
      { keyVersion: vault.keyVersion, master: vault.master, recovery: vault.recovery },
    ],
  };
  const changed = { ...bundle, vaults: [jumped, ...unchangedVaults] };
  expect(await result(await call("/keys", { bundle: changed, baseVersion: 1 }))).toStrictEqual({
    status: 400,
    body: { error: "VAULT_IDENTITY_MISMATCH" },
  });
  expect(accounts.updateKeys).not.toHaveBeenCalled();
});
it.for(["0", "1", "9007199254740991"])("accepts safe sync cursor %s", async (cursor) => {
  items.pull.mockResolvedValueOnce({ events: [], cursor: Number(cursor), more: false });
  expect((await call(`/sync?cursor=${cursor}`)).status).toBe(200);
  expect(items.pull).toHaveBeenCalledWith(userId, Number(cursor));
});
it.for(["-1", "1.5", "NaN", "Infinity", "9007199254740992"])(
  "rejects unsafe sync cursor %s",
  async (cursor) => {
    expect((await call(`/sync?cursor=${cursor}`)).status).toBe(400);
    expect(items.pull).not.toHaveBeenCalled();
  },
);
it("defaults a missing cursor to zero and preserves repository error semantics", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  items.pull.mockResolvedValueOnce({ events: [], cursor: 0, more: false });
  expect(await result(await call("/sync"))).toStrictEqual({
    status: 200,
    body: { events: [], cursor: 0, more: false },
  });
  expect(items.pull).toHaveBeenCalledWith(userId, 0);
  for (const [error, status, message] of [
    ["SYNC_ROLLBACK", 409, "SYNC_ROLLBACK"],
    ["MUTATION_REUSE", 409, "MUTATION_REUSE"],
    ["ITEM_NOT_FOUND", 404, "NOT_FOUND"],
    ["SQL secret detail", 500, "REQUEST_FAILED"],
  ] as const) {
    items.pull.mockRejectedValueOnce(new Error(error));
    expect(await result(await call("/sync?cursor=1"))).toStrictEqual({
      status,
      body: { error: message },
    });
  }
  expect(logged).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(logged.mock.calls[0]?.[0]))).toMatchObject({
    level: "error",
    operation: "sync_pull",
    error_code: "API_REQUEST_FAILED",
    app_version: expect.stringMatching(/^\d+\.\d+\.\d+$/) as unknown,
    environment: "development",
    correlation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
    status: 500,
  });
});
it("logs only a fixed failure code when a database write error contains private parameters", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  items.push.mockRejectedValueOnce(
    new Error(
      `Failed query: insert into items values (?, ?, ?)\nparams: ${userId},${item.id},${JSON.stringify(item)}`,
      { cause: new Error("private database diagnostic") },
    ),
  );
  expect(
    await result(await call("/sync", { id: item.revisionId, baseVersion: 0, item })),
  ).toStrictEqual({
    status: 500,
    body: { error: "REQUEST_FAILED" },
  });
  expect(logged).toHaveBeenCalledTimes(1);
  const rawLog = String(logged.mock.calls[0]?.[0]);
  expect(JSON.parse(rawLog)).toMatchObject({
    level: "error",
    operation: "sync_push",
    error_code: "API_REQUEST_FAILED",
    app_version: expect.stringMatching(/^\d+\.\d+\.\d+$/) as unknown,
    environment: "development",
    correlation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
    status: 500,
  });
  for (const secret of [userId, item.id, item.content.data, "private database diagnostic"]) {
    expect(rawLog).not.toContain(secret);
  }
});

it("fences a baseVersion via POST /api/keys/fence without requiring recent reauth", async () => {
  accounts.fenceKeyVersion.mockResolvedValueOnce({ bundle, bundleVersion: 2 });
  expect(await result(await call("/keys/fence", { baseVersion: 1 }))).toStrictEqual({
    status: 200,
    body: { bundle, version: 2 },
  });
  expect(accounts.fenceKeyVersion).toHaveBeenCalledWith(userId, 1);
  expect((await call("/keys/fence", { baseVersion: 0 })).status).toBe(400);
});
