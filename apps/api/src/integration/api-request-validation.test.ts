import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { assert, vi, expect, it } from "vite-plus/test";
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
import { tokenHash } from "../../../../packages/auth/src/index"; // Mock only external persistence and the authenticator; exercise real routing, schemas and hashing.
import { app } from "../index";
import {
  registerFixtureHooks,
  accounts,
  webauthn,
  bundle,
  userId,
  deviceId,
  chromeUserAgent,
  session,
  env,
  rateLimit,
  authLimit,
  call,
  serverRequest,
  result,
  cookies,
} from "./api.fixture";
registerFixtureHooks();
it.for<Record<string, string>>([
  { Origin: "https://evil.example" },
  { Origin: "" },
  { "X-Veylo-Request": "" },
  { "Content-Type": "text/plain" },
  { "Content-Type": "" },
])(
  "rejects mutation requests with invalid CSRF headers %j before touching storage",
  async (headers) => {
    for (const path of ["/sync", "/logout"]) {
      expect(await result(await call(path, {}, "POST", headers))).toStrictEqual({
        status: 403,
        body: { error: "ORIGIN_REJECTED" },
      });
    }
    expect(accounts.session).not.toHaveBeenCalled();
    expect(accounts.removeSession).not.toHaveBeenCalled();
  },
);
it("accepts JSON charset parameters but limits oversized bodies", async () => {
  const response = await call("/logout", {}, "POST", {
    "Content-Type": "application/json; charset=utf-8",
  });
  expect(response.status).toBe(200);
  const huge = await app.request(
    serverRequest("/sync", { method: "POST", headers: { "Content-Length": "1100001" }, body: "x" }),
    undefined,
    env,
  );
  expect(huge.status).toBe(413);
  expect(accounts.vault).not.toHaveBeenCalled();
});
it("fails closed without a rate limiter and rejects exhausted API and auth limits", async () => {
  env.RATE_LIMITER = undefined;
  expect(await result(await call("/health"))).toStrictEqual({
    status: 503,
    body: { error: "RATE_LIMITER_REQUIRED" },
  });
  env.RATE_LIMITER = { limit: vi.fn().mockRejectedValue(new Error("binding failure")) };
  expect(await result(await call("/health"))).toStrictEqual({
    status: 503,
    body: { error: "RATE_LIMITER_UNAVAILABLE" },
  });
  env.RATE_LIMITER = { limit: vi.fn().mockResolvedValue({ success: false }) };
  expect((await call("/health")).status).toBe(429);
  env.RATE_LIMITER = { limit: vi.fn().mockResolvedValue({ success: true }) };
  env.AUTH_LIMITER = { limit: vi.fn().mockRejectedValue(new Error("auth binding failure")) };
  expect(await result(await call("/auth/login/options", {}))).toStrictEqual({
    status: 503,
    body: { error: "RATE_LIMITER_UNAVAILABLE" },
  });
  env.AUTH_LIMITER = { limit: vi.fn().mockResolvedValue({ success: false }) };
  expect((await call("/auth/login/options", {})).status).toBe(429);
  expect((await call("/account/recovery-key/options", {})).status).toBe(429);
  expect((await call("/account/recovery-key/verify", {})).status).toBe(429);
  env.AUTH_LIMITER = undefined;
  expect((await call("/auth/login/options", {})).status).toBe(429);
  expect(webauthn.generateAuthenticationOptions).not.toHaveBeenCalled();
});
it("keys auth and API throttling by the connecting IP", async () => {
  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "challenge" });
  await call("/auth/login/options", {}, "POST", { "CF-Connecting-IP": "192.0.2.1" });
  expect(authLimit).toHaveBeenCalledWith({ key: "192.0.2.1" });
  expect(rateLimit).toHaveBeenCalledWith({ key: "auth:192.0.2.1" });
  await call("/health");
  expect(rateLimit).toHaveBeenCalledWith({ key: "api:local" });
});
it("rejects missing, expired, and revoked sessions", async () => {
  expect(await result(await call("/me", undefined, "GET", { Cookie: "" }))).toStrictEqual({
    status: 401,
    body: { error: "AUTH_REQUIRED" },
  });
  accounts.session.mockImplementationOnce(async () => {});
  expect(await result(await call("/me"))).toStrictEqual({
    status: 401,
    body: { error: "SESSION_EXPIRED" },
  });
  accounts.session.mockResolvedValueOnce({ session, device: { status: "revoked" } });
  expect(
    await result(await call("/me", undefined, "GET", { "User-Agent": chromeUserAgent })),
  ).toStrictEqual({
    status: 401,
    body: { error: "DEVICE_REVOKED" },
  });
  accounts.session.mockResolvedValueOnce({ session, device: { status: "rejected" } });
  expect(
    await result(await call("/me", undefined, "GET", { "User-Agent": chromeUserAgent })),
  ).toStrictEqual({
    status: 401,
    body: { error: "SESSION_EXPIRED" },
  });
  expect(accounts.updateDeviceName).not.toHaveBeenCalled();
});
it("distinguishes missing sessions on revoked devices from expired sessions using the device cookie", async () => {
  const cookieHeader = { Cookie: "veylo_session=session-token; veylo_device=device-token" };
  accounts.session.mockImplementation(async () => {});
  accounts.deviceByTokenHash
    .mockResolvedValueOnce({ id: deviceId, status: "revoked" })
    .mockResolvedValueOnce({ id: deviceId, status: "approved" })
    .mockResolvedValueOnce({ id: deviceId, status: "rejected" });

  expect(await result(await call("/me", undefined, "GET", cookieHeader))).toStrictEqual({
    status: 401,
    body: { error: "DEVICE_REVOKED" },
  });
  expect(await result(await call("/me", undefined, "GET", cookieHeader))).toStrictEqual({
    status: 401,
    body: { error: "SESSION_EXPIRED" },
  });
  expect(await result(await call("/me", undefined, "GET", cookieHeader))).toStrictEqual({
    status: 401,
    body: { error: "SESSION_EXPIRED" },
  });
});
it.for(["approved", "pending"])(
  "refreshes the current %s device name from its own browser without changing its approval",
  async (status) => {
    const device = { id: deviceId, status, name: "このブラウザ" };
    accounts.session.mockResolvedValue({ session, device });
    const response = await call("/me", undefined, "GET", { "User-Agent": chromeUserAgent });
    expect(await result(response)).toStrictEqual({
      status: 200,
      body: {
        userId,
        deviceId,
        deviceName: "このブラウザ",
        approved: status === "approved",
        deviceKeyEnrolled: false,
        hasGrant: false,
        hasRecoveryKey: false,
        keyFingerprint: null,
        rpId: "localhost",
        encryptedDisplayName: null,
      },
    });
    expect(accounts.updateDeviceName).toHaveBeenCalledExactlyOnceWith(
      userId,
      deviceId,
      "Windows · Chrome 142.0.0.0",
    );
    accounts.updateDeviceName.mockClear();
    device.name = "Windows · Chrome 142.0.0.0";
    await call("/me", undefined, "GET", { "User-Agent": chromeUserAgent });
    await call("/me", undefined, "GET", { "User-Agent": "unknown" });
    await call("/me");
    expect(accounts.updateDeviceName).not.toHaveBeenCalled();
  },
);
it("allows pending devices to inspect identity, start recovery, and logout, while denying data access", async () => {
  accounts.session.mockResolvedValue({ session, device: { status: "pending" } });
  expect(await result(await call("/me"))).toStrictEqual({
    status: 200,
    body: {
      userId,
      deviceId,
      deviceName: null,
      approved: false,
      deviceKeyEnrolled: false,
      hasGrant: false,
      hasRecoveryKey: false,
      keyFingerprint: null,
      rpId: "localhost",
      encryptedDisplayName: null,
    },
  });
  expect(await result(await call("/devices/recover/options", {}))).toStrictEqual({
    status: 409,
    body: { error: "RECOVERY_NOT_CONFIGURED" },
  });
  for (const path of ["/keys", "/devices", "/sessions", "/sync", `/files/${crypto.randomUUID()}`]) {
    expect(await result(await call(path))).toStrictEqual({
      status: 403,
      body: { error: "DEVICE_APPROVAL_REQUIRED" },
    });
  }
  const logout = await call("/logout", {});
  expect(logout.status).toBe(200);
  expect(cookies()).toContain("veylo_session=;");
  expect(accounts.removeSession).toHaveBeenCalledWith(
    await tokenHash("session-token"),
    undefined,
    undefined,
  );
  for (const [path, body] of [
    [`/devices/${deviceId}/approve`, {}],
    ["/auth/reauth/options", {}],
    ["/keys", { bundle, baseVersion: 1 }],
  ] as const) {
    expect(await result(await call(path, body))).toStrictEqual({
      status: 403,
      body: { error: "DEVICE_APPROVAL_REQUIRED" },
    });
  }
  expect(accounts.changeDevice).not.toHaveBeenCalled();
  expect(accounts.updateKeys).not.toHaveBeenCalled();
  expect((await call("/sessions/revoke", {})).status).toBe(403);
  expect(accounts.removeSessions).not.toHaveBeenCalled();
});
it("ends all account sessions after recent authentication while preserving approved devices", async () => {
  expect(await result(await call("/sessions/revoke", {}))).toStrictEqual({
    status: 200,
    body: { ok: true },
  });
  expect(accounts.removeSessions).toHaveBeenCalledExactlyOnceWith(userId);
  expect(accounts.changeDevice).not.toHaveBeenCalled();
  for (const name of ["session", "human", "challenge"]) {
    expect(cookies()).toContain(`veylo_${name}=;`);
  }
});
it("records activity only for the approved Cookie identity and never requests human clearance on expiry", async () => {
  const activity = "/session/activity";
  const scope = { userId, deviceId };
  expect((await call(activity, scope, "POST", { Cookie: "" }, false)).status).toBe(401);
  for (const mismatch of [{ userId: crypto.randomUUID() }, { deviceId: crypto.randomUUID() }]) {
    expect(await result(await call(activity, { ...scope, ...mismatch }))).toStrictEqual({
      status: 409,
      body: { error: "SESSION_CHANGED" },
    });
  }
  expect(accounts.recordActivity).not.toHaveBeenCalled();
  expect(await result(await call(activity, scope))).toStrictEqual({
    status: 200,
    body: { ok: true },
  });
  expect(accounts.recordActivity).toHaveBeenCalledExactlyOnceWith(userId);
});
it("logs out over HTTPS and expires the Secure host session cookie", async () => {
  env.APP_ORIGIN = "https://vault.example.org";
  const response = await call("/logout", {}, "POST", {
    Cookie: "__Host-veylo_session=session-token.family; __Host-veylo_device=active.other",
  });
  expect(await result(response)).toStrictEqual({ status: 200, body: { ok: true } });
  expect(accounts.removeSession).toHaveBeenCalledWith(
    await tokenHash("session-token.family"),
    await tokenHash("active"),
    "family",
  );
  for (const attribute of ["__Host-veylo_session=;", "Max-Age=0", "Path=/", "Secure"]) {
    expect(cookies()).toContain(attribute);
  }
});
it.for([
  ["", 0],
  ["veylo_device=active.other", 1],
  ["veylo_session=expired-session", 1],
] as const)(
  "logs out without human verification even when the session is missing or expired (%s)",
  async ([cookie, expectedRemovals]) => {
    accounts.session.mockImplementation(async () => {});
    expect(
      await result(await call("/logout", {}, "POST", { Cookie: cookie }, false)),
    ).toStrictEqual({
      status: 200,
      body: { ok: true },
    });
    expect(accounts.session).not.toHaveBeenCalled();
    expect(accounts.removeSession).toHaveBeenCalledTimes(expectedRemovals);
    for (const name of ["session", "human", "challenge"]) {
      expect(cookies()).toContain(`veylo_${name}=;`);
    }
  },
);
it("reports an attempt to revoke the final approved device as a recoverable conflict", async () => {
  accounts.changeDevice.mockRejectedValue(new Error("LAST_APPROVED_DEVICE"));
  expect(await result(await call(`/devices/${deviceId}/revoke`, {}))).toStrictEqual({
    status: 409,
    body: { error: "LAST_APPROVED_DEVICE" },
  });
});

it.for([
  [400, "INVALID_REQUEST"],
  [401, "AUTH_REQUIRED"],
  [403, "FORBIDDEN"],
  [404, "NOT_FOUND"],
  [409, "CONFLICT"],
  [429, "RATE_LIMITED"],
  [503, "REQUEST_FAILED"],
] as const)("maps a message-less HTTP %i to %s", async ([status, error]) => {
  accounts.session.mockRejectedValueOnce(new HTTPException(status));
  expect(await result(await call("/me"))).toStrictEqual({ status, body: { error } });
});

it.for([
  [new Error("ITEM_NOT_FOUND"), 404, "NOT_FOUND"],
  [new SyntaxError("private payload"), 400, "INVALID_REQUEST"],
  [new Error("private storage diagnostics"), 500, "REQUEST_FAILED"],
] as const)("maps %s to a public response with status %i", async ([failure, status, error]) => {
  accounts.session.mockRejectedValueOnce(failure);
  expect(await result(await call("/me"))).toStrictEqual({ status, body: { error } });
});

it("conceals validation issues in the HTTP response", async () => {
  const invalid = v.safeParse(v.string(), 42);
  assert(!invalid.success);
  accounts.session.mockRejectedValueOnce(new v.ValiError(invalid.issues));
  expect(await result(await call("/me"))).toStrictEqual({
    status: 400,
    body: { error: "INVALID_REQUEST" },
  });
});
