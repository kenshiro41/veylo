import { vi, expect, it } from "vite-plus/test";
import { testSession } from "../../../../../tests/fixtures/session";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import {
  currentDb,
  registerFixtureHooks,
  password,
  initial,
} from "@/application/account/vault-auth.fixture";
import {
  connect,
  disconnect,
  connectKeys,
  lockVault,
  openVault,
  reauthenticate,
  rotate,
  updatePassword,
  useVault,
} from "@/application/vault.client";
import { jsonBody } from "../../../../../tests/fixtures/http";
registerFixtureHooks();
it("submits reauthentication responses and signed deviceProof to the bound session endpoint", async () => {
  const reauthDeviceId = crypto.randomUUID();
  const fetch = vi.fn(async (_path: string, _init?: RequestInit) =>
    Response.json({
      challenge: "challenge",
      rp: { name: "Veylo" },
      user: { id: "user", name: "user", displayName: "user" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      deviceId: reauthDeviceId,
    }),
  );
  vi.stubGlobal("fetch", fetch);
  await reauthenticate();
  expect(fetch.mock.calls[0][0]).toBe("/api/auth/reauth/options");
  expect(fetch).toHaveBeenLastCalledWith(
    "/api/auth/reauth/verify",
    expect.objectContaining({ method: "POST" }) as unknown,
  );
  expect(jsonBody(fetch.mock.calls[1]?.[1])).toMatchObject({
    response: { id: "authentication-response", clientExtensionResults: {} },
    deviceProof: { deviceId: reauthDeviceId },
  });
});
it.each(["password", "recovery", "rotation"] as const)(
  "rejects a registered vault's %s change after logout and can still reconnect",
  async (operation) => {
    useVault.setState({ session: testSession() });
    await currentDb().meta.put({ key: "userId", value: initial.bundle.id });
    await currentDb().meta.put({ key: "keyVersion", value: 7 });
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith("/options"))
        return Response.json({
          challenge: "challenge",
          rp: { name: "Veylo" },
          user: { id: "user", name: "user", displayName: "user" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          deviceId: crypto.randomUUID(),
        });
      if (path.endsWith("/verify"))
        return Response.json({
          userId: initial.bundle.id,
          approved: true,
          deviceId: crypto.randomUUID(),
        });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 7 });
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    });
    vi.stubGlobal("fetch", fetch);
    await disconnect();
    fetch.mockClear();
    const change =
      operation === "rotation"
        ? rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey)
        : updatePassword(
            operation === "recovery" ? initial.recoveryKey : password,
            "replacement master password",
            operation === "recovery",
          );
    await expect(change).rejects.toThrow("オンライン");
    expect(fetch).not.toHaveBeenCalled();
    expect(await currentDb().bundle()).toEqual(initial.bundle);
    expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
    expect(useVault.getState()).toMatchObject({ phase: "open", bundle: initial.bundle });
    await connect("login");
    expect(useVault.getState()).toMatchObject({
      session: { approved: true },
      syncStatus: "同期済み",
    });
  },
);
it.each(["offline", "unapproved", "version-only"] as const)(
  "rejects password changes for a registered vault that is %s",
  async (condition) => {
    await currentDb().meta.put({ key: "keyVersion", value: 7 });
    useVault.setState({
      session: condition === "version-only" ? null : testSession(condition === "offline"),
    });
    if (condition === "offline") vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(updatePassword(password, "replacement master password")).rejects.toThrow(
      "オンライン",
    );
    expect(await currentDb().bundle()).toEqual(initial.bundle);
    expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
    expect(fetch).not.toHaveBeenCalled();
  },
);
it("requires a connection for a bound account even before its first key upload", async () => {
  await currentDb().meta.put({ key: "userId", value: initial.bundle.id });
  await expect(updatePassword(password, "replacement master password")).rejects.toThrow(
    "オンライン",
  );
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBeUndefined();
});
it.each(["password", "rotation"] as const)(
  "keeps local-only %s changes available offline",
  async (operation) => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    if (operation === "rotation")
      await rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey);
    else await updatePassword(password, "replacement master password");
    await lockVault();
    await openVault(
      operation === "rotation" ? initial.recoveryKey : "replacement master password",
      operation === "rotation",
    );
    expect(useVault.getState().phase).toBe("open");
  },
);
it("preserves the old master and local key version after a failed cloud key CAS", async () => {
  useVault.setState({ session: testSession() });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({
        challenge: "challenge",
        rp: { name: "Veylo" },
        user: { id: "user", name: "user", displayName: "user" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        deviceId: crypto.randomUUID(),
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ error: "KEY_CONFLICT" }, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  await expect(updatePassword(password, "replacement master password")).rejects.toMatchObject({
    status: 409,
  });
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
  expect(useVault.getState()).toMatchObject({ phase: "open", bundle: initial.bundle });
  expect(jsonBody(fetch.mock.calls[2][1]).baseVersion).toBe(7);
});
it("persists a successfully reauthenticated password change and its cloud version", async () => {
  useVault.setState({ session: testSession() });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({
        challenge: "challenge",
        rp: { name: "Veylo" },
        user: { id: "user", name: "user", displayName: "user" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        deviceId: crypto.randomUUID(),
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ version: 8 }));
  vi.stubGlobal("fetch", fetch);
  await updatePassword(password, "replacement master password");
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(8);
  expect((await currentDb().bundle())?.kdf?.salt).not.toBe(initial.bundle.kdf.salt);
  await lockVault();
  await openVault("replacement master password");
  expect(useVault.getState().phase).toBe("open");
});

it("rejects a malformed keys response without changing the local bundle or version", async () => {
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ bundle: initial.bundle, version: 7.5 })),
  );
  await expect(connectKeys()).rejects.toThrow();
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
  expect(useVault.getState().phase).toBe("open");
});
