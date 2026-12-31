import { vi, expect, it } from "vite-plus/test";
vi.mock("../sync/trash-gc", () => ({ drainTrashAttachments: vi.fn() }));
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
import { jsonBody } from "../../../../tests/fixtures/http";
import { humanCookie } from "../../../../tests/fixtures/human"; // Mock only external persistence and the authenticator; exercise real routing, schemas and hashing.
import { scheduled } from "../index";
import {
  storedFile,
  registerFixtureHooks,
  accounts,
  items,
  env,
  call,
  result,
  cookies,
  webauthn,
} from "./api.fixture";
registerFixtureHooks();
it("waits for scheduled auth cleanup and reports database failures", async () => {
  const cleanup = Promise.withResolvers<void>();
  accounts.removeExpiredAuthData.mockReturnValueOnce(cleanup.promise);
  let finished = false;
  const task = scheduled({ scheduledTime: Date.now(), cron: "0 * * * *", noRetry() {} }, env).then(
    () => {
      return (finished = true);
    },
  );
  await Promise.resolve();
  expect(finished).toBe(false);
  cleanup.resolve();
  await task;
  expect(finished).toBe(true);
  expect(accounts.removeExpiredAuthData).toHaveBeenCalledExactlyOnceWith();
  accounts.removeExpiredAuthData.mockRejectedValueOnce(new Error("D1 unavailable"));
  await expect(
    scheduled({ scheduledTime: Date.now(), cron: "0 * * * *", noRetry() {} }, env),
  ).rejects.toThrow("D1 unavailable");
});
it.for([
  ["/auth/register/options", "POST", {}],
  ["/auth/register/verify", "POST", {}],
  ["/auth/login/options", "POST", {}],
  ["/auth/login/verify", "POST", {}],
  ["/turnstile/status", "GET", undefined],
] as const)(
  "rejects unverified requests to %s even when a valid session cookie is present",
  async ([path, method, body]) => {
    const response = await call(path, body, method, {}, false);
    expect(await result(response)).toStrictEqual({
      status: 403,
      body: { error: "TURNSTILE_REQUIRED", sitekey: env.TURNSTILE_SITE_KEY },
    });
    expect(accounts.session).not.toHaveBeenCalled();
    expect(accounts.consumeChallenge).not.toHaveBeenCalled();
    expect(accounts.register).not.toHaveBeenCalled();
  },
);
it.for([
  ["/auth/reauth/options", "POST", {}],
  ["/auth/reauth/verify", "POST", {}],
  ["/sync", "POST", {}],
  ["/keys", "GET", undefined],
  ["/workspaces", "GET", undefined],
  [`/files/${crypto.randomUUID()}`, "GET", undefined],
  [`/pages/${crypto.randomUUID()}/socket`, "GET", undefined],
] as const)(
  "rejects anonymous unverified requests to %s before storage or authentication",
  async ([path, method, body]) => {
    const response = await call(path, body, method, { Cookie: "" }, false);
    expect(await result(response)).toStrictEqual({
      status: 403,
      body: { error: "TURNSTILE_REQUIRED", sitekey: env.TURNSTILE_SITE_KEY },
    });
    expect(accounts.session).not.toHaveBeenCalled();
    expect(accounts.consumeChallenge).not.toHaveBeenCalled();
    expect(items.push).not.toHaveBeenCalled();
  },
);
it("rejects expired, forged and differently signed human cookies on auth entrypoints", async () => {
  for (const human of [
    "veylo_human=forged",
    await humanCookie(env.TURNSTILE_SECRET_KEY, false, Date.now() - 1),
    await humanCookie("attacker-key", false),
  ]) {
    expect(
      (
        await call(
          "/auth/login/options",
          {},
          "POST",
          { Cookie: `veylo_session=x; ${human}` },
          false,
        )
      ).status,
    ).toBe(403);
  }
  expect(accounts.session).not.toHaveBeenCalled();
});
it("allows valid authenticated sessions on data and reauth APIs without Turnstile while enforcing expiry and reauth", async () => {
  const expired = await humanCookie(env.TURNSTILE_SECRET_KEY, false, Date.now() - 1);
  const headers = { Cookie: `veylo_session=valid-token; ${expired}` };
  expect((await call("/me", undefined, "GET", headers, false)).status).toBe(200);
  expect((await call("/keys", undefined, "GET", headers, false)).status).toBe(200);
  expect((await call("/devices", undefined, "GET", headers, false)).status).toBe(200);
  webauthn.generateAuthenticationOptions.mockResolvedValueOnce({ challenge: "reauth-challenge" });
  expect((await call("/auth/reauth/options", {}, "POST", headers, false)).status).toBe(200);
  accounts.session.mockResolvedValueOnce(null);
  expect(await result(await call("/me", undefined, "GET", headers, false))).toStrictEqual({
    status: 401,
    body: { error: "SESSION_EXPIRED" },
  });
  accounts.session.mockResolvedValueOnce({
    session: { id: "s", userId: "u", deviceId: "d", reauthAt: 0, expiresAt: Date.now() + 60000 },
    device: { id: "d", status: "approved" },
  });
  expect(await result(await call("/sessions/revoke", {}, "POST", headers, false))).toStrictEqual({
    status: 403,
    body: { error: "REAUTH_REQUIRED" },
  });
});
it("validates Turnstile on the server and grants a signed Secure cookie without a login session", async () => {
  env.APP_ORIGIN = "https://vault.example.org";
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ success: true, hostname: "verify-vault.example.org", action: "api" }),
    );
  expect(
    await result(
      await call(
        "/turnstile/verify",
        { token: "valid-token" },
        "POST",
        { "CF-Connecting-IP": "192.0.2.1" },
        false,
      ),
    ),
  ).toStrictEqual({ status: 200, body: { ok: true } });
  const payload = jsonBody(fetch.mock.calls[0][1]);
  expect(fetch.mock.calls[0][0]).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
  expect(payload).toStrictEqual({
    secret: env.TURNSTILE_SECRET_KEY,
    response: "valid-token",
    remoteip: "192.0.2.1",
  });
  for (const attribute of [
    "__Host-veylo_human=",
    "Max-Age=3600",
    "HttpOnly",
    "Secure",
    "SameSite=Strict",
    "Path=/",
  ]) {
    expect(cookies()).toContain(attribute);
  }
  expect(cookies()).not.toContain(env.TURNSTILE_SECRET_KEY);
  const human = cookies().split(";")[0];
  expect((await call("/turnstile/status", undefined, "GET", { Cookie: human }, false)).status).toBe(
    200,
  );
  expect((await call("/keys", undefined, "GET", { Cookie: human }, false)).status).toBe(401);
});
it.for([
  { success: false, "error-codes": ["timeout-or-duplicate"] },
  { success: true, hostname: "evil.example", action: "api" },
  { success: true, hostname: "localhost", action: "api" },
  { success: true, hostname: "127.0.0.1", action: "login" },
  { success: true },
  null,
])(
  "rejects invalid, replayed or incorrectly scoped Turnstile responses %j",
  async (verification) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(verification));
    expect(
      await result(await call("/turnstile/verify", { token: "token" }, "POST", {}, false)),
    ).toStrictEqual({ status: 403, body: { error: "TURNSTILE_INVALID" } });
    expect(cookies()).toBe("");
  },
);
it("fails closed when Siteverify is unavailable or its response is malformed", async () => {
  vi.spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce(new Response("{}", { status: 503 }))
    .mockResolvedValueOnce(new Response("not JSON"));
  for (let attempt = 0; attempt < 3; attempt++) {
    expect(
      await result(await call("/turnstile/verify", { token: "token" }, "POST", {}, false)),
    ).toStrictEqual({ status: 503, body: { error: "TURNSTILE_UNAVAILABLE" } });
  }
  expect(cookies()).toBe("");
});
it("rejects missing configuration and test keys outside local development", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  for (const [origin, sitekey, secret] of [
    ["https://vault.example.org", "", "secret"],
    ["https://vault.example.org", "sitekey", ""],
    [
      "https://vault.example.org",
      "1x00000000000000000000AA",
      "1x0000000000000000000000000000000AA",
    ],
    ["http://vault.example.org", "1x00000000000000000000AA", "1x0000000000000000000000000000000AA"],
  ]) {
    env.APP_ORIGIN = origin;
    env.TURNSTILE_SITE_KEY = sitekey;
    env.TURNSTILE_SECRET_KEY = secret;
    for (const path of ["/turnstile/verify", "/auth/login/options"]) {
      expect((await call(path, { token: "token" }, "POST", {}, false)).status).toBe(503);
    }
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(accounts.addChallenge).not.toHaveBeenCalled();
});
it("accepts official dummy verification only on local development origins", async () => {
  env.TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
  env.TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ success: true, hostname: "example.com" }),
  );
  expect(
    (await call("/turnstile/verify", { token: "XXXX.DUMMY.TOKEN.XXXX" }, "POST", {}, false)).status,
  ).toBe(200);
});
it.for([undefined, "", "x".repeat(2049), 123])(
  "rejects an invalid Turnstile token %j before validation",
  async (token) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    expect((await call("/turnstile/verify", { token }, "POST", {}, false)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  },
);
it("keeps account erasure disabled by default, and rejects restored sessions with a closure record", async () => {
  for (const path of [
    "/account/erasure/prepare",
    "/account/erasure/commit",
    "/account/erasure/status",
    "/auth/erasure/options",
    "/auth/erasure/verify",
  ]) {
    expect((await call(path, {})).status).toBe(404);
  }
  env.ACCOUNT_ERASURE = "review";
  env.ERASURE_LEDGER = { ...env.FILES, get: async () => storedFile("closed") };
  expect((await call("/me")).status).toBe(401);
  expect((await call("/keys")).status).toBe(401);
});
