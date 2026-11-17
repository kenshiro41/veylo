import { jsonBody } from "../../../tests/fixtures/http";
import type {
  D1Database,
  R2Bucket,
  DurableObjectNamespace,
  ScheduledController,
} from "@cloudflare/workers-types";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { app, scheduled, type Env } from "./index";
import legacy from "../../../tests/fixtures/legacy-backup.json";
import { encryptedItem, syncEvent } from "../../../tests/fixtures/encrypted";
import { REAUTH_LIFETIME, tokenHash } from "../../../packages/auth/src/index";
import { humanCookie } from "../../../tests/fixtures/human";

// Mock only external persistence and the authenticator; exercise real routing, schemas and hashing.
const { accounts, items, webauthn } = vi.hoisted(() => ({
  accounts: {
    account: vi.fn(),
    assertAuthorized: vi.fn(),
    session: vi.fn(),
    passkey: vi.fn(),
    addChallenge: vi.fn(),
    consumeChallenge: vi.fn(),
    register: vi.fn(),
    advanceCounter: vi.fn(),
    reauthenticate: vi.fn(),
    deviceByToken: vi.fn(),
    addDevice: vi.fn(),
    updateDeviceName: vi.fn(),
    removeSession: vi.fn(),
    removeSessions: vi.fn(),
    removeExpiredAuthData: vi.fn(),
    startSession: vi.fn(),
    updateKeys: vi.fn(),
    listDevices: vi.fn(),
    changeDevice: vi.fn(),
    listSessions: vi.fn(),
    vault: vi.fn(),
    addAttachment: vi.fn(),
    attachment: vi.fn(),
    listWorkspaces: vi.fn(),
    createWorkspace: vi.fn(),
    renameWorkspace: vi.fn(),
    addInvitation: vi.fn(),
    invitation: vi.fn(),
    joinWorkspace: vi.fn(),
    stopSharing: vi.fn(),
  },
  items: { pull: vi.fn(), push: vi.fn() },
  webauthn: {
    generateAuthenticationOptions: vi.fn(),
    generateRegistrationOptions: vi.fn(),
    verifyAuthenticationResponse: vi.fn(),
    verifyRegistrationResponse: vi.fn(),
  },
}));
vi.mock("@veylo/db", () => ({
  D1AccountRepository: function () {
    return accounts;
  },
  D1ItemRepository: function () {
    return items;
  },
}));
vi.mock("@simplewebauthn/server", () => webauthn);

const bundle = legacy.bundle;
const userId = bundle.id;
const deviceId = crypto.randomUUID();
const chromeUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const session = {
  id: "session-hash",
  userId,
  deviceId,
  reauthAt: Date.now(),
  expiresAt: Date.now() + 600000,
  createdAt: Date.now(),
};
let env: Env;
let pages: {
  idFromName: ReturnType<typeof vi.fn<(name: string) => string>>;
  get: ReturnType<
    typeof vi.fn<() => { fetch: ReturnType<typeof vi.fn<(request: Request) => Promise<Response>>> }>
  >;
};
let rateLimit: ReturnType<typeof vi.fn<Env["RATE_LIMITER"]["limit"]>>;
let authLimit: ReturnType<typeof vi.fn<Env["AUTH_LIMITER"]["limit"]>>;
let files: {
  get: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};
let appendHeader: MockInstance<Headers["append"]>;
let setHeader: MockInstance<Headers["set"]>;
afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  appendHeader = vi.spyOn(Headers.prototype, "append");
  setHeader = vi.spyOn(Headers.prototype, "set");
  for (const mock of [
    ...Object.values(accounts),
    ...Object.values(items),
    ...Object.values(webauthn),
  ])
    mock.mockReset();
  files = {
    get: vi.fn().mockResolvedValue(null),
    put: vi.fn().mockResolvedValue({ etag: "etag" }),
    delete: vi.fn(),
  };
  pages = {
    idFromName: vi.fn((name: string) => name),
    get: vi.fn(() => ({
      fetch: vi
        .fn<(request: Request) => Promise<Response>>()
        .mockResolvedValue(new Response(null, { status: 204 })),
    })),
  };
  rateLimit = vi.fn().mockResolvedValue({ success: true });
  authLimit = vi.fn().mockResolvedValue({ success: true });
  env = {
    DB: {} as D1Database,
    FILES: files as unknown as R2Bucket,
    PAGES: pages as unknown as DurableObjectNamespace,
    APP_ORIGIN: "http://localhost",
    RP_ID: "localhost",
    TURNSTILE_SITE_KEY: "0x4test-site-key",
    TURNSTILE_SECRET_KEY: "test-secret-key",
    RATE_LIMITER: { limit: rateLimit },
    AUTH_LIMITER: { limit: authLimit },
  };
  accounts.session.mockResolvedValue({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "approved" },
  });
  accounts.account.mockResolvedValue({ id: userId, bundle, bundleVersion: 1 });
  accounts.addInvitation.mockResolvedValue({ meta: { changes: 1 } });
  accounts.addAttachment.mockResolvedValue({ meta: { changes: 1 } });
  accounts.vault.mockResolvedValue({ ...bundle.vaults[0], deleted: false });
});

it("waits for scheduled auth cleanup and reports database failures", async () => {
  const cleanup = Promise.withResolvers<void>();
  accounts.removeExpiredAuthData.mockReturnValueOnce(cleanup.promise);
  let finished = false;
  const task = scheduled({} as ScheduledController, env).then(() => {
    finished = true;
  });
  await Promise.resolve();
  expect(finished).toBe(false);
  cleanup.resolve();
  await task;
  expect(finished).toBe(true);
  expect(accounts.removeExpiredAuthData).toHaveBeenCalledExactlyOnceWith();
  accounts.removeExpiredAuthData.mockRejectedValueOnce(new Error("D1 unavailable"));
  await expect(scheduled({} as ScheduledController, env)).rejects.toThrow("D1 unavailable");
});

async function call(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  headers: Record<string, string> = {},
  verified = true,
) {
  const cookie = headers.Cookie ?? "veylo_session=session-token";
  const human = verified
    ? await humanCookie(env.TURNSTILE_SECRET_KEY, env.APP_ORIGIN.startsWith("https:"))
    : "";
  return app.request(
    serverRequest(path, {
      method,
      headers: {
        Origin: env.APP_ORIGIN,
        "X-Veylo-Request": "1",
        "Content-Type": "application/json",
        ...headers,
        Cookie: [cookie, human].filter(Boolean).join("; "),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    undefined,
    env,
  );
}
function serverRequest(path: string, init: RequestInit) {
  const request = new Request(`http://localhost/api${path}`, init);
  // Browser Request strips server-only Origin/Cookie headers; Hono receives them on the Worker.
  const headers = new Headers(init.headers);
  if (typeof init.body === "string" && !headers.has("Content-Length"))
    headers.set("Content-Length", String(new TextEncoder().encode(init.body).length));
  Object.defineProperty(request, "headers", { value: headers });
  return request;
}
async function result(response: Response) {
  const body: unknown = await response.json();
  return { status: response.status, body };
}
// Browser Response hides Set-Cookie; inspect the outgoing headers before that browser filter.
const cookies = () =>
  [...appendHeader.mock.calls, ...setHeader.mock.calls]
    .filter(([name]) => name.toLowerCase() === "set-cookie")
    .map(([, value]) => value)
    .join("; ");

it.each([
  ["/auth/register/options", "POST"],
  ["/auth/register/verify", "POST"],
  ["/auth/login/options", "POST"],
  ["/auth/login/verify", "POST"],
  ["/auth/reauth/options", "POST"],
  ["/auth/reauth/verify", "POST"],
  ["/sync", "POST"],
  ["/keys", "GET"],
  ["/workspaces", "GET"],
  [`/files/${crypto.randomUUID()}`, "GET"],
  [`/pages/${crypto.randomUUID()}/socket`, "GET"],
])("rejects unverified requests to %s before storage or authentication", async (path, method) => {
  const response = await call(path, method === "POST" ? {} : undefined, method, {}, false);
  expect(await result(response)).toEqual({
    status: 403,
    body: { error: "TURNSTILE_REQUIRED", sitekey: env.TURNSTILE_SITE_KEY },
  });
  expect(accounts.session).not.toHaveBeenCalled();
  expect(accounts.consumeChallenge).not.toHaveBeenCalled();
  expect(accounts.register).not.toHaveBeenCalled();
  expect(items.push).not.toHaveBeenCalled();
});

it("rejects expired, forged and differently signed human cookies even with a valid session", async () => {
  for (const human of [
    "veylo_human=forged",
    await humanCookie(env.TURNSTILE_SECRET_KEY, false, Date.now() - 1),
    await humanCookie("attacker-key", false),
  ])
    expect(
      (await call("/keys", undefined, "GET", { Cookie: `veylo_session=x; ${human}` }, false))
        .status,
    ).toBe(403);
  expect(accounts.session).not.toHaveBeenCalled();
});

it("validates Turnstile on the server and grants a signed Secure cookie without a login session", async () => {
  env.APP_ORIGIN = "https://vault.example.org";
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ success: true, hostname: "vault.example.org", action: "api" }),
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
  ).toEqual({ status: 200, body: { ok: true } });
  const payload = jsonBody(fetch.mock.calls[0][1]);
  expect(fetch.mock.calls[0][0]).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
  expect(payload).toEqual({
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
  ])
    expect(cookies()).toContain(attribute);
  expect(cookies()).not.toContain(env.TURNSTILE_SECRET_KEY);
  const human = cookies().split(";")[0];
  expect((await call("/turnstile/status", undefined, "GET", { Cookie: human }, false)).status).toBe(
    200,
  );
  expect((await call("/keys", undefined, "GET", { Cookie: human }, false)).status).toBe(401);
});

it.each([
  { success: false, "error-codes": ["timeout-or-duplicate"] },
  { success: true, hostname: "evil.example", action: "api" },
  { success: true, hostname: "localhost", action: "login" },
  { success: true },
  null,
])(
  "rejects invalid, replayed or incorrectly scoped Turnstile responses %j",
  async (verification) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(verification));
    expect(
      await result(await call("/turnstile/verify", { token: "token" }, "POST", {}, false)),
    ).toEqual({
      status: 403,
      body: { error: "TURNSTILE_INVALID" },
    });
    expect(cookies()).toBe("");
  },
);

it("fails closed when Siteverify is unavailable or its response is malformed", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  for (const response of [
    new Error("network"),
    new Response("{}", { status: 503 }),
    new Response("not JSON"),
  ]) {
    if (response instanceof Error) fetch.mockRejectedValueOnce(response);
    else fetch.mockResolvedValueOnce(response);
    expect(
      await result(await call("/turnstile/verify", { token: "token" }, "POST", {}, false)),
    ).toEqual({
      status: 503,
      body: { error: "TURNSTILE_UNAVAILABLE" },
    });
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
    for (const path of ["/turnstile/verify", "/auth/login/options"])
      expect((await call(path, { token: "token" }, "POST", {}, false)).status).toBe(503);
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

it.each([undefined, "", "x".repeat(2049), 123])(
  "rejects an invalid Turnstile token before validation",
  async (token) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    expect((await call("/turnstile/verify", { token }, "POST", {}, false)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("validates workspace keys and ownership for creation, renaming and invitations", async () => {
  const workspace = {
    id: crypto.randomUUID(),
    ownerId: userId,
    metadata: bundle.vaults[0].master,
    access: { vaultId: bundle.vaults[0].id, keyVersion: 1, wrappedKey: bundle.vaults[0].master },
  };
  accounts.listWorkspaces.mockResolvedValue([workspace]);
  expect((await result(await call("/workspaces"))).body).toEqual([workspace]);
  expect((await call("/workspaces", workspace)).status).toBe(201);
  expect((await call("/workspaces", { ...workspace, ownerId: crypto.randomUUID() })).status).toBe(
    400,
  );
  expect(
    (
      await call("/workspaces", {
        ...workspace,
        access: { ...workspace.access, vaultId: crypto.randomUUID() },
      })
    ).status,
  ).toBe(400);
  const sharedVault = { id: workspace.id, userId, kind: "workspace", keyVersion: 1 };
  accounts.vault.mockResolvedValue(sharedVault);
  expect(
    (await call(`/workspaces/${workspace.id}`, { metadata: workspace.metadata }, "PUT")).status,
  ).toBe(200);
  const invitation = {
    id: crypto.randomUUID(),
    token: "A".repeat(43),
    encryptedKey: workspace.metadata,
  };
  expect((await call(`/workspaces/${workspace.id}/invitations`, invitation)).status).toBe(201);
  expect(accounts.addInvitation).toHaveBeenCalledWith(
    expect.objectContaining({
      tokenHash: expect.any(String) as unknown,
      workspaceId: workspace.id,
    }),
    1,
    userId,
  );
  expect((accounts.addInvitation.mock.calls[0][0] as { tokenHash: string }).tokenHash).not.toBe(
    invitation.token,
  );
  accounts.vault.mockResolvedValue({ ...sharedVault, userId: crypto.randomUUID() });
  expect(
    (await call(`/workspaces/${workspace.id}`, { metadata: workspace.metadata }, "PUT")).status,
  ).toBe(403);
  expect((await call(`/workspaces/${workspace.id}/invitations`, invitation)).status).toBe(403);
  expect((await call("/workspaces/invitations/preview", invitation)).status).toBe(404);
  accounts.invitation.mockResolvedValue({ ...workspace, encryptedKey: invitation.encryptedKey });
  expect((await call("/workspaces/invitations/preview", invitation)).status).toBe(200);
  accounts.joinWorkspace.mockResolvedValue(true);
  expect((await call("/workspaces/join", { ...invitation, access: workspace.access })).status).toBe(
    200,
  );
  accounts.joinWorkspace.mockResolvedValue(false);
  expect((await call("/workspaces/join", { ...invitation, access: workspace.access })).status).toBe(
    409,
  );
});

it("scopes shared sync to a membership and the workspace owner's stream", async () => {
  const ownerId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const change = encryptedItem({ vaultId: workspaceId });
  const mutation = { id: change.revisionId, baseVersion: 0, item: change };
  accounts.vault.mockResolvedValue({
    id: workspaceId,
    userId: ownerId,
    kind: "workspace",
    keyVersion: 1,
  });
  items.push.mockResolvedValue({ ok: true, event: syncEvent(change) });
  expect((await call("/sync", mutation)).status).toBe(200);
  expect(items.push).toHaveBeenCalledWith(ownerId, mutation, userId);
  items.pull.mockResolvedValue({ events: [], cursor: 0, more: false });
  expect((await call(`/sync?workspace=${workspaceId}&cursor=0`)).status).toBe(200);
  expect(items.pull).toHaveBeenCalledWith(ownerId, 0, workspaceId);
  accounts.vault.mockResolvedValue(undefined);
  expect((await call(`/sync?workspace=${workspaceId}`)).status).toBe(404);
  expect((await call("/sync", mutation)).status).toBe(404);
});

it.each([undefined, { userId, kind: "passwords" }])(
  "denies workspace renaming and invitations without an eligible owned vault: %j",
  async (vault) => {
    const id = crypto.randomUUID();
    accounts.vault.mockResolvedValue(vault);
    expect(
      (await call(`/workspaces/${id}`, { metadata: bundle.vaults[0].master }, "PUT")).status,
    ).toBe(403);
    expect(
      (
        await call(`/workspaces/${id}/invitations`, {
          id: crypto.randomUUID(),
          token: "A".repeat(43),
          encryptedKey: bundle.vaults[0].master,
        })
      ).status,
    ).toBe(403);
    expect(accounts.renameWorkspace).not.toHaveBeenCalled();
    expect(accounts.addInvitation).not.toHaveBeenCalled();
  },
);

it("returns a retryable error when a saved sync event cannot be broadcast", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const mutation = { id: item.revisionId, baseVersion: 0, item };
  items.push.mockResolvedValue({ ok: true, event: syncEvent(item) });
  pages.get.mockReturnValue({
    fetch: vi.fn().mockResolvedValue(new Response(null, { status: 503 })),
  });
  expect(await result(await call("/sync", mutation))).toEqual({
    status: 503,
    body: { error: "REALTIME_UNAVAILABLE" },
  });
  expect(items.push).toHaveBeenCalledExactlyOnceWith(userId, mutation, userId);
});

it.each(["workspace", "notes", undefined])(
  "checks workspace membership before forwarding a shared socket: %s",
  async (kind) => {
    const id = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    accounts.vault.mockResolvedValue(kind ? { id: workspaceId, kind } : undefined);
    const forward = vi
      .fn<(request: Request) => Promise<Response>>()
      .mockResolvedValue(new Response(null, { status: 204 }));
    pages.get.mockReturnValue({ fetch: forward });
    const response = await call(`/pages/${id}/socket?workspace=${workspaceId}`, undefined, "GET", {
      Upgrade: "websocket",
    });
    expect(response.status).toBe(kind === "workspace" ? 204 : 404);
    if (kind === "workspace") {
      expect(pages.idFromName).toHaveBeenCalledExactlyOnceWith(`${workspaceId}:${id}`);
      const request = forward.mock.calls[0][0] as Request;
      expect(request.headers.get("X-Veylo-Workspace")).toBe(workspaceId);
      expect(request.headers.get("X-Veylo-User")).toBe(userId);
      expect(request.headers.get("X-Veylo-Session")).toBe(session.id);
    } else {
      expect(pages.get).not.toHaveBeenCalled();
    }
  },
);

it("serves public health with security headers and no storage access", async () => {
  const response = await app.request("/api/health", {}, env);
  expect(await result(response.clone())).toEqual({ status: 200, body: { ok: true } });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(accounts.session).not.toHaveBeenCalled();
});

it("guards page sockets by exact origin, session, approval and page identity", async () => {
  const id = crypto.randomUUID();
  expect((await call(`/pages/${id}/socket`)).status).toBe(426);
  expect(
    (
      await call(`/pages/${id}/socket`, undefined, "GET", {
        Origin: "https://evil.example",
        Upgrade: "websocket",
      })
    ).status,
  ).toBe(403);
  expect(
    (await call("/pages/invalid/socket", undefined, "GET", { Upgrade: "websocket" })).status,
  ).toBe(400);
  expect(
    (await call(`/pages/${id}/socket`, undefined, "GET", { Cookie: "", Upgrade: "websocket" }))
      .status,
  ).toBe(401);
  accounts.session.mockResolvedValueOnce({ session, device: { status: "pending" } });
  expect(
    (await call(`/pages/${id}/socket`, undefined, "GET", { Upgrade: "websocket" })).status,
  ).toBe(403);
  await call(`/pages/${id}/socket`, undefined, "GET", {
    Upgrade: "websocket",
    "X-Veylo-User": "forged",
  });
  expect(pages.idFromName).toHaveBeenLastCalledWith(`${userId}:${id}`);
  const outcome = pages.get.mock.results.at(-1)!;
  if (outcome.type !== "return") throw new Error("Expected a Durable Object stub");
  const stub = outcome.value;
  const forwarded = stub.fetch.mock.calls[0][0];
  expect(forwarded.headers.get("X-Veylo-User")).toBe(userId);
  expect(forwarded.headers.get("X-Veylo-Session")).toBe(session.id);
});

it.each<Record<string, string>>([
  { Origin: "https://evil.example" },
  { Origin: "" },
  { "X-Veylo-Request": "" },
  { "Content-Type": "text/plain" },
  { "Content-Type": "" },
])(
  "rejects mutation requests with invalid CSRF headers %j before touching storage",
  async (headers) => {
    for (const path of ["/sync", "/logout"])
      expect(await result(await call(path, {}, "POST", headers))).toEqual({
        status: 403,
        body: { error: "ORIGIN_REJECTED" },
      });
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
    serverRequest("/sync", {
      method: "POST",
      headers: { "Content-Length": "1100001" },
      body: "x",
    }),
    undefined,
    env,
  );
  expect(huge.status).toBe(413);
  expect(accounts.vault).not.toHaveBeenCalled();
});

it("fails closed without a rate limiter and rejects exhausted API and auth limits", async () => {
  env.RATE_LIMITER = undefined as unknown as Env["RATE_LIMITER"];
  expect(await result(await call("/health"))).toEqual({
    status: 503,
    body: { error: "RATE_LIMITER_REQUIRED" },
  });
  env.RATE_LIMITER = { limit: vi.fn().mockResolvedValue({ success: false }) };
  expect((await call("/health")).status).toBe(429);
  env.RATE_LIMITER = { limit: vi.fn().mockResolvedValue({ success: true }) };
  env.AUTH_LIMITER = { limit: vi.fn().mockResolvedValue({ success: false }) };
  expect((await call("/auth/login/options", {})).status).toBe(429);
  env.AUTH_LIMITER = undefined as unknown as Env["AUTH_LIMITER"];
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
  expect(await result(await call("/me", undefined, "GET", { Cookie: "" }))).toEqual({
    status: 401,
    body: { error: "AUTH_REQUIRED" },
  });
  accounts.session.mockResolvedValueOnce(undefined);
  expect(await result(await call("/me"))).toEqual({
    status: 401,
    body: { error: "SESSION_EXPIRED" },
  });
  accounts.session.mockResolvedValueOnce({ session, device: { status: "revoked" } });
  expect((await call("/me", undefined, "GET", { "User-Agent": chromeUserAgent })).status).toBe(401);
  expect(accounts.updateDeviceName).not.toHaveBeenCalled();
});

it.each(["approved", "pending"])(
  "refreshes the current %s device name from its own browser without changing its approval",
  async (status) => {
    const device = { id: deviceId, status, name: "このブラウザ" };
    accounts.session.mockResolvedValue({ session, device });
    const response = await call("/me", undefined, "GET", { "User-Agent": chromeUserAgent });
    expect(await result(response)).toEqual({
      status: 200,
      body: { userId, deviceId, approved: status === "approved" },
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

it("allows pending devices to inspect identity and logout, but denies data access", async () => {
  accounts.session.mockResolvedValue({ session, device: { status: "pending" } });
  expect(await result(await call("/me"))).toEqual({
    status: 200,
    body: { userId, deviceId, approved: false },
  });
  for (const path of ["/keys", "/devices", "/sessions", "/sync", `/files/${crypto.randomUUID()}`])
    expect(await result(await call(path))).toEqual({
      status: 403,
      body: { error: "DEVICE_APPROVAL_REQUIRED" },
    });
  const logout = await call("/logout", {});
  expect(logout.status).toBe(200);
  expect(cookies()).toContain("veylo_session=;");
  expect(accounts.removeSession).toHaveBeenCalledWith(await tokenHash("session-token"));
  for (const [path, body] of [
    [`/devices/${deviceId}/approve`, {}],
    ["/auth/reauth/options", {}],
    ["/keys", { bundle, baseVersion: 1 }],
  ] as const)
    expect(await result(await call(path, body))).toEqual({
      status: 403,
      body: { error: "DEVICE_APPROVAL_REQUIRED" },
    });
  expect(accounts.changeDevice).not.toHaveBeenCalled();
  expect(accounts.updateKeys).not.toHaveBeenCalled();
  expect((await call("/sessions/revoke", {})).status).toBe(403);
  expect(accounts.removeSessions).not.toHaveBeenCalled();
});

it("ends all account sessions after recent authentication while preserving approved devices", async () => {
  expect(await result(await call("/sessions/revoke", {}))).toEqual({
    status: 200,
    body: { ok: true },
  });
  expect(accounts.removeSessions).toHaveBeenCalledExactlyOnceWith(userId);
  expect(accounts.changeDevice).not.toHaveBeenCalled();
  for (const name of ["session", "human", "challenge"])
    expect(cookies()).toContain(`veylo_${name}=;`);
});

it("logs out over HTTPS and expires the Secure host session cookie", async () => {
  env.APP_ORIGIN = "https://vault.example.org";
  const response = await call("/logout", {}, "POST", {
    Cookie: "__Host-veylo_session=session-token",
  });
  expect(await result(response)).toEqual({ status: 200, body: { ok: true } });
  expect(accounts.removeSession).toHaveBeenCalledWith(await tokenHash("session-token"));
  for (const attribute of ["__Host-veylo_session=;", "Max-Age=0", "Path=/", "Secure"])
    expect(cookies()).toContain(attribute);
});

it.each(["", "veylo_session=expired-session"])(
  "logs out without human verification even when the session is missing or expired (%s)",
  async (cookie) => {
    accounts.session.mockResolvedValue(undefined);
    expect(await result(await call("/logout", {}, "POST", { Cookie: cookie }, false))).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(accounts.session).not.toHaveBeenCalled();
    expect(accounts.removeSession).toHaveBeenCalledTimes(cookie ? 1 : 0);
    for (const name of ["session", "human", "challenge"])
      expect(cookies()).toContain(`veylo_${name}=;`);
  },
);

it("reports an attempt to revoke the final approved device as a recoverable conflict", async () => {
  accounts.changeDevice.mockRejectedValue(new Error("LAST_APPROVED_DEVICE"));
  expect(await result(await call(`/devices/${deviceId}/revoke`, {}))).toEqual({
    status: 409,
    body: { error: "LAST_APPROVED_DEVICE" },
  });
});

it("returns only the current account's keys, devices, and sessions", async () => {
  accounts.listDevices.mockResolvedValue([{ id: deviceId }]);
  accounts.listSessions.mockResolvedValue([{ deviceId }]);
  expect(await result(await call("/keys"))).toEqual({ status: 200, body: { bundle, version: 1 } });
  expect(await result(await call("/devices"))).toEqual({ status: 200, body: [{ id: deviceId }] });
  expect(await result(await call("/sessions"))).toEqual({ status: 200, body: [{ deviceId }] });
  expect(accounts.listDevices).toHaveBeenCalledWith(userId);
  expect(accounts.listSessions).toHaveBeenCalledWith(userId);
});

it("requires recent authentication for key and device changes at the exact expiry boundary", async () => {
  const now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    accounts.session.mockResolvedValue({
      session: { ...session, reauthAt: now - REAUTH_LIFETIME - 1 },
      device: { status: "approved" },
    });
    for (const [path, body] of [
      ["/keys", { bundle, baseVersion: 1 }],
      ["/sessions/revoke", {}],
      [`/devices/${deviceId}/approve`, {}],
      [`/devices/${deviceId}/revoke`, {}],
    ] as const)
      expect(await result(await call(path, body))).toEqual({
        status: 403,
        body: { error: "REAUTH_REQUIRED" },
      });
    accounts.session.mockResolvedValue({
      session: { ...session, reauthAt: now - REAUTH_LIFETIME },
      device: { status: "approved" },
    });
    accounts.changeDevice.mockResolvedValue(true);
    expect((await call(`/devices/${deviceId}/revoke`, {})).status).toBe(200);
  } finally {
    clock.mockRestore();
  }
});

it.each(["approve", "revoke"])(
  "applies %s only to an owned device and returns 404 when unavailable",
  async (action) => {
    accounts.changeDevice.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await result(await call(`/devices/${deviceId}/${action}`, {}))).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(accounts.changeDevice).toHaveBeenCalledWith(userId, deviceId, action);
    expect((await call(`/devices/${deviceId}/${action}`, {})).status).toBe(404);
    expect((await call(`/devices/invalid/${action}`, {})).status).toBe(400);
    expect((await call(`/devices/${deviceId}/other`, {})).status).toBe(400);
  },
);

it("accepts compatible key updates and a single-version rotation, rejecting stale compare-and-swap", async () => {
  accounts.updateKeys
    .mockResolvedValueOnce({ bundleVersion: 2 })
    .mockResolvedValueOnce({ bundleVersion: 2 })
    .mockResolvedValueOnce(undefined);
  expect(await result(await call("/keys", { bundle, baseVersion: 1 }))).toEqual({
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
  ).toEqual({ status: 409, body: { error: "KEY_CONFLICT" } });
  accounts.account.mockResolvedValueOnce(undefined);
  expect((await call("/keys", { bundle, baseVersion: 1 })).status).toBe(409);
});

it.each(["account", "vault-id", "vault-kind", "version-jump", "missing-vault", "history-loss"])(
  "rejects a key update that changes %s",
  async (kind) => {
    const changed = structuredClone(bundle);
    if (kind === "account") changed.id = crypto.randomUUID();
    if (kind === "vault-id") changed.vaults[0].id = crypto.randomUUID();
    if (kind === "vault-kind")
      changed.vaults.reverse().forEach((v, i) => {
        v.kind = i === 0 ? "notes" : "passwords";
      });
    if (kind === "version-jump") changed.vaults[0].keyVersion += 2;
    if (kind === "missing-vault") changed.vaults.pop();
    if (kind === "history-loss")
      accounts.account.mockResolvedValueOnce({
        bundle: {
          ...bundle,
          vaults: bundle.vaults.map((v) => ({
            ...v,
            previous: [{ keyVersion: 1, master: v.master, recovery: v.recovery }],
          })),
        },
        bundleVersion: 1,
      });
    expect(await result(await call("/keys", { bundle: changed, baseVersion: 1 }))).toEqual({
      status: 400,
      body: { error: "VAULT_IDENTITY_MISMATCH" },
    });
    expect(accounts.updateKeys).not.toHaveBeenCalled();
  },
);

it.each(["0", "1", "9007199254740991"])("accepts safe sync cursor %s", async (cursor) => {
  items.pull.mockResolvedValueOnce({ events: [], cursor: Number(cursor), more: false });
  expect((await call(`/sync?cursor=${cursor}`)).status).toBe(200);
  expect(items.pull).toHaveBeenCalledWith(userId, Number(cursor));
});

it.each(["-1", "1.5", "NaN", "Infinity", "9007199254740992"])(
  "rejects unsafe sync cursor %s",
  async (cursor) => {
    expect((await call(`/sync?cursor=${cursor}`)).status).toBe(400);
    expect(items.pull).not.toHaveBeenCalled();
  },
);

it("defaults a missing cursor to zero and preserves repository error semantics", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  items.pull.mockResolvedValueOnce({ events: [], cursor: 0, more: false });
  expect(await result(await call("/sync"))).toEqual({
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
    expect(await result(await call("/sync?cursor=1"))).toEqual({
      status,
      body: { error: message },
    });
  }
  expect(logged).toHaveBeenCalledExactlyOnceWith("API_REQUEST_FAILED");
});

it("logs only a fixed failure code when a database write error contains private parameters", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  items.push.mockRejectedValueOnce(
    new Error(
      `Failed query: insert into items values (?, ?, ?)\nparams: ${userId},${item.id},${JSON.stringify(item)}`,
      {
        cause: new Error("private database diagnostic"),
      },
    ),
  );
  expect(await result(await call("/sync", { id: item.revisionId, baseVersion: 0, item }))).toEqual({
    status: 500,
    body: { error: "REQUEST_FAILED" },
  });
  expect(logged).toHaveBeenCalledExactlyOnceWith("API_REQUEST_FAILED");
});

it("accepts current keys and precise conflicts but rejects retired and unknown write keys", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const mutation = { id: item.revisionId, baseVersion: 0, item };
  const event = syncEvent(item);
  items.push
    .mockResolvedValueOnce({ ok: true, event })
    .mockResolvedValueOnce({ ok: false, item, version: 2 });
  expect(await result(await call("/sync", mutation))).toEqual({ status: 200, body: event });
  expect(items.push).toHaveBeenCalledWith(userId, mutation, userId);
  expect(await result(await call("/sync", mutation))).toEqual({
    status: 409,
    body: { item, version: 2 },
  });
  expect(
    await result(await call("/sync", { ...mutation, item: { ...item, keyVersion: 999 } })),
  ).toEqual({ status: 422, body: { error: "KEY_REFRESH_REQUIRED" } });
  accounts.vault.mockResolvedValueOnce({ ...bundle.vaults[0], keyVersion: 2 });
  expect((await call("/sync", mutation)).status).toBe(422);
  expect(items.push).toHaveBeenCalledTimes(2);
});

it("rejects an offline write encrypted with a retired key before persisting it", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  accounts.account.mockResolvedValue({
    bundle: {
      ...bundle,
      vaults: [
        {
          ...bundle.vaults[0],
          keyVersion: 2,
          previous: [bundle.vaults[0]],
        },
      ],
    },
  });
  accounts.vault.mockResolvedValue({ ...bundle.vaults[0], keyVersion: 2 });
  items.push.mockResolvedValue({ ok: true, event: syncEvent(item) });
  expect(await result(await call("/sync", { id: item.revisionId, baseVersion: 0, item }))).toEqual({
    status: 422,
    body: { error: "KEY_REFRESH_REQUIRED" },
  });
  expect(items.push).not.toHaveBeenCalled();
});

it("reports a key change racing with persistence as requiring a refresh", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  items.push.mockRejectedValueOnce(new Error("KEY_REFRESH_REQUIRED"));
  expect(await result(await call("/sync", { id: item.revisionId, baseVersion: 0, item }))).toEqual({
    status: 422,
    body: { error: "KEY_REFRESH_REQUIRED" },
  });
});

it.each([undefined, { deleted: true, kind: "notes" }, { deleted: false, kind: "passwords" }])(
  "denies sync into unavailable or retired vault %j",
  async (vault) => {
    accounts.vault.mockResolvedValueOnce(vault);
    const item = encryptedItem();
    expect((await call("/sync", { id: item.revisionId, baseVersion: 0, item })).status).toBe(404);
    expect(items.push).not.toHaveBeenCalled();
  },
);

it("rejects malformed JSON and invalid mutation IDs before accessing vault data", async () => {
  const response = await app.request(
    serverRequest("/sync", {
      method: "POST",
      headers: {
        Origin: env.APP_ORIGIN,
        "X-Veylo-Request": "1",
        "Content-Type": "application/json",
        Cookie: `veylo_session=x; ${await humanCookie(env.TURNSTILE_SECRET_KEY, false)}`,
      },
      body: "{",
    }),
    undefined,
    env,
  );
  expect(await result(response)).toEqual({ status: 400, body: { error: "INVALID_REQUEST" } });
  const item = encryptedItem();
  expect((await call("/sync", { id: crypto.randomUUID(), baseVersion: 0, item })).status).toBe(400);
  expect(accounts.vault).not.toHaveBeenCalled();
});

it("uploads immutable attachments under the account namespace and accepts exact retries", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  expect(await result(await call(`/files/${asset.id}`, asset, "PUT"))).toEqual({
    status: 200,
    body: { id: asset.id },
  });
  expect(files.put).toHaveBeenCalledWith(
    expect.stringMatching(new RegExp(`^${userId}/${asset.id}/[0-9a-f-]{36}$`)),
    JSON.stringify(asset),
    {
      httpMetadata: { contentType: "application/octet-stream" },
      onlyIf: { etagDoesNotMatch: "*" },
    },
  );
  files.get.mockResolvedValueOnce({ text: async () => JSON.stringify(asset) });
  expect((await call(`/files/${asset.id}`, asset, "PUT")).status).toBe(200);
  expect(files.put).toHaveBeenCalledTimes(1);
  expect(accounts.addAttachment).toHaveBeenCalledWith(
    expect.objectContaining({
      id: asset.id,
      userId,
      vaultId: asset.vaultId,
      objectKey: expect.stringMatching(
        new RegExp(`^${userId}/${asset.id}/[0-9a-f-]{36}$`),
      ) as unknown,
    }),
    1,
    userId,
  );
  files.get.mockResolvedValueOnce({ text: async () => "different encrypted content" });
  expect(await result(await call(`/files/${asset.id}`, asset, "PUT"))).toEqual({
    status: 409,
    body: { error: "IMMUTABLE_FILE" },
  });
  files.put.mockResolvedValueOnce(null);
  expect((await call(`/files/${asset.id}`, asset, "PUT")).status).toBe(409);
});

it("requires a recently authenticated workspace owner and valid wrapping key to stop sharing", async () => {
  const id = crypto.randomUUID();
  const access = {
    vaultId: bundle.vaults[0].id,
    keyVersion: 1,
    wrappedKey: bundle.vaults[0].master,
  };
  const body = { access, metadata: bundle.vaults[0].master, baseVersion: 1 };
  accounts.vault.mockResolvedValue({ id, userId, kind: "workspace", keyVersion: 1 });
  accounts.stopSharing.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await call(`/workspaces/${id}/stop-sharing`, body)).status).toBe(200);
  expect(accounts.stopSharing).toHaveBeenCalledWith(
    userId,
    { id, ownerId: userId, access, metadata: body.metadata },
    1,
  );
  expect((await call(`/workspaces/${id}/stop-sharing`, body)).status).toBe(409);
  expect(
    (
      await call(`/workspaces/${id}/stop-sharing`, {
        ...body,
        access: { ...access, vaultId: crypto.randomUUID() },
      })
    ).status,
  ).toBe(400);
  for (const vault of [
    undefined,
    { userId: crypto.randomUUID(), kind: "workspace" },
    { userId, kind: "notes" },
    { userId, kind: "workspace", deleted: true },
  ]) {
    accounts.vault.mockResolvedValueOnce(vault);
    expect((await call(`/workspaces/${id}/stop-sharing`, body)).status).toBe(403);
  }
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() - REAUTH_LIFETIME - 1 },
    device: { status: "approved" },
  });
  expect((await call(`/workspaces/${id}/stop-sharing`, body)).status).toBe(403);
  expect(accounts.stopSharing).toHaveBeenCalledTimes(2);
});

it("rejects an invitation created with a retired workspace key", async () => {
  const id = crypto.randomUUID();
  accounts.vault.mockResolvedValueOnce({ id, userId, kind: "workspace", keyVersion: 2 });
  accounts.addInvitation.mockResolvedValueOnce({ meta: { changes: 0 } });
  expect(
    (
      await call(`/workspaces/${id}/invitations`, {
        id: crypto.randomUUID(),
        token: "A".repeat(43),
        encryptedKey: bundle.vaults[0].master,
      })
    ).status,
  ).toBe(409);
});

it("rejects old-generation file writes and fences metadata registration against rotation", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  accounts.vault.mockResolvedValue({ ...bundle.vaults[0], keyVersion: 2 });
  expect((await call(`/files/${asset.id}`, asset, "PUT")).status).toBe(422);
  expect(files.put).not.toHaveBeenCalled();
  accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
  expect((await call(`/files/${asset.id}`, { ...asset, keyVersion: 2 }, "PUT")).status).toBe(422);
  expect(files.put).toHaveBeenCalledWith(
    expect.stringMatching(new RegExp(`^${userId}/${asset.id}/2/[0-9a-f-]{36}$`)),
    expect.any(String),
    expect.any(Object),
  );
  accounts.attachment.mockResolvedValueOnce({ objectKey: `${userId}/${asset.id}` });
  expect((await call(`/files/${asset.id}`, { ...asset, keyVersion: 2 }, "PUT")).status).toBe(409);
});

it("validates attachment ownership, path identity and stored JSON before returning bytes", async () => {
  const item = encryptedItem();
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  expect((await call(`/files/${crypto.randomUUID()}`, asset, "PUT")).status).toBe(404);
  for (const vault of [
    undefined,
    { deleted: true, kind: "notes" },
    { deleted: false, kind: "passwords" },
  ]) {
    accounts.vault.mockResolvedValueOnce(vault);
    expect((await call(`/files/${asset.id}`, asset, "PUT")).status).toBe(404);
  }
  expect(files.put).not.toHaveBeenCalled();
  expect((await call(`/files/${asset.id}`)).status).toBe(404);
  accounts.attachment.mockResolvedValue({
    vaultId: asset.vaultId,
    objectKey: `${userId}/${asset.id}`,
  });
  files.get.mockResolvedValueOnce({ text: async () => JSON.stringify(asset) });
  expect(await result(await call(`/files/${asset.id}`))).toEqual({ status: 200, body: asset });
  expect(files.get).toHaveBeenLastCalledWith(`${userId}/${asset.id}`);
  accounts.vault.mockResolvedValueOnce(undefined);
  expect((await call(`/files/${asset.id}`)).status).toBe(404);
  files.get.mockResolvedValueOnce(null);
  expect((await call(`/files/${asset.id}`)).status).toBe(404);
  expect(files.get).toHaveBeenLastCalledWith(`${userId}/${asset.id}`);
  files.get.mockResolvedValueOnce({ text: async () => "{" });
  expect((await call(`/files/${asset.id}`)).status).toBe(400);
  expect((await call("/files/invalid")).status).toBe(400);
});

it("issues single-use registration challenges with secure production cookie attributes", async () => {
  env.APP_ORIGIN = "https://vault.example.org";
  env.RP_ID = "vault.example.org";
  accounts.account.mockResolvedValueOnce(undefined);
  webauthn.generateRegistrationOptions.mockResolvedValue({ challenge: "challenge-value" });
  const response = await call("/auth/register/options", { bundleId: userId });
  expect(response.status).toBe(200);
  expect(cookies()).toMatch(/__Host-veylo_challenge=[A-Za-z0-9_-]{43}(?:;|$)/);
  expect(
    cookies()
      .split(";")
      .map((attribute) => attribute.trim()),
  ).toEqual(
    expect.arrayContaining(["Max-Age=300", "Path=/", "HttpOnly", "Secure", "SameSite=Strict"]),
  );
  expect(accounts.addChallenge).toHaveBeenCalledWith(
    expect.objectContaining({
      purpose: "register",
      userId,
      sessionId: null,
      challenge: "challenge-value",
    }),
  );
  expect(webauthn.generateRegistrationOptions).toHaveBeenCalledWith(
    expect.objectContaining({
      rpID: env.RP_ID,
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    }),
  );
  expect((await call("/auth/register/options", { bundleId: userId })).status).toBe(409);
});

it("rejects missing, consumed, cross-account and invalid registration challenges", async () => {
  expect(await result(await call("/auth/register/verify", {}))).toEqual({
    status: 400,
    body: { error: "CHALLENGE_MISSING" },
  });
  const headers = { Cookie: "veylo_challenge=challenge-token" };
  expect(await result(await call("/auth/register/verify", {}, "POST", headers))).toEqual({
    status: 400,
    body: { error: "CHALLENGE_EXPIRED" },
  });
  accounts.consumeChallenge.mockResolvedValue({
    userId: crypto.randomUUID(),
    challenge: "challenge",
    deviceId,
  });
  const body = { response: {}, bundle, name: "browser" };
  expect((await call("/auth/register/verify", body, "POST", headers)).status).toBe(400);
  accounts.consumeChallenge.mockResolvedValue({ userId, challenge: "challenge", deviceId });
  for (const response of [null, [], "", false])
    expect(
      (await call("/auth/register/verify", { ...body, response }, "POST", headers)).status,
    ).toBe(400);
  webauthn.verifyRegistrationResponse.mockRejectedValueOnce(new Error("signature"));
  expect(await result(await call("/auth/register/verify", body, "POST", headers))).toEqual({
    status: 400,
    body: { error: "PASSKEY_INVALID" },
  });
  for (const verified of [{ verified: false }, { verified: true }]) {
    webauthn.verifyRegistrationResponse.mockResolvedValueOnce(verified);
    expect((await call("/auth/register/verify", body, "POST", headers)).status).toBe(400);
  }
  expect(accounts.register).not.toHaveBeenCalled();
});

it.each([
  { transports: undefined, userAgent: "" },
  { transports: ["internal"], userAgent: chromeUserAgent },
])(
  "registers verified credentials and stores hashed tokens with %j",
  async ({ transports, userAgent }) => {
    accounts.consumeChallenge.mockResolvedValue({ userId, challenge: "challenge", deviceId });
    webauthn.verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: {
          id: "credential-id",
          publicKey: new Uint8Array([251, 255]),
          counter: 0,
          transports,
        },
      },
    });
    const response = await call("/auth/register/verify", { response: {}, bundle }, "POST", {
      Cookie: "veylo_challenge=x",
      "User-Agent": userAgent,
    });
    expect(await result(response.clone())).toEqual({
      status: 200,
      body: { userId, deviceId, approved: true },
    });
    expect(accounts.register).toHaveBeenCalledWith(
      expect.objectContaining({
        bundle,
        deviceId,
        name: userAgent ? "Windows · Chrome 142.0.0.0" : "OS不明 · ブラウザ不明",
        credential: {
          id: "credential-id",
          publicKey: "-_8",
          counter: 0,
          transports: transports ?? [],
        },
        deviceHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
        sessionHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
      }),
    );
    expect(webauthn.verifyRegistrationResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedChallenge: "challenge",
        expectedOrigin: env.APP_ORIGIN,
        expectedRPID: env.RP_ID,
        requireUserVerification: true,
      }),
    );
    expect(cookies()).toContain("veylo_session=");
    expect(cookies()).toContain("veylo_device=");
  },
);

it("binds reauthentication challenges to both the current account and session", async () => {
  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "challenge" });
  expect((await call("/auth/reauth/options", {})).status).toBe(200);
  expect(accounts.addChallenge).toHaveBeenCalledWith(
    expect.objectContaining({ purpose: "reauth", userId, sessionId: session.id }),
  );
  expect((await call("/auth/login/options", {})).status).toBe(200);
  expect(accounts.addChallenge).toHaveBeenLastCalledWith(
    expect.objectContaining({ purpose: "login", userId: null, sessionId: null }),
  );
});

function authentication() {
  accounts.consumeChallenge.mockResolvedValue({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "challenge",
  });
  accounts.passkey.mockResolvedValue({
    id: "credential-id",
    userId,
    publicKey: "-_8",
    counter: 1,
    transports: ["internal"],
  });
  accounts.advanceCounter.mockResolvedValue({ counter: 2 });
  webauthn.verifyAuthenticationResponse.mockResolvedValue({
    verified: true,
    authenticationInfo: { newCounter: 2 },
  });
}
const authHeaders = {
  Cookie: "veylo_challenge=x; veylo_session=old-session; veylo_device=known-device",
};
const authResponse = { id: "credential-id", response: { userHandle: btoa(userId) } };

it.each(["login", "reauth"])(
  "rejects invalid discoverable user handles during %s without side effects",
  async (purpose) => {
    authentication();
    for (const response of [
      undefined,
      null,
      {},
      { userHandle: null },
      { userHandle: 123 },
      { userHandle: "" },
      { userHandle: userId },
      { userHandle: btoa(crypto.randomUUID()) },
      { userHandle: `${btoa(userId)}=` },
      { userHandle: ` ${btoa(userId)}` },
    ]) {
      expect(
        await result(
          await call(`/auth/${purpose}/verify`, { ...authResponse, response }, "POST", authHeaders),
        ),
      ).toEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });
    }
    expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled();
    expect(accounts.advanceCounter).not.toHaveBeenCalled();
    expect(accounts.reauthenticate).not.toHaveBeenCalled();
    expect(accounts.startSession).not.toHaveBeenCalled();
    expect(accounts.removeSession).not.toHaveBeenCalled();
    expect(accounts.addDevice).not.toHaveBeenCalled();
    expect(cookies()).not.toContain("veylo_session=");
    expect(cookies()).not.toContain("veylo_device=");
  },
);

it("rejects absent credentials, invalid signatures and failed counter compare-and-swap", async () => {
  authentication();
  accounts.passkey.mockResolvedValueOnce(undefined);
  expect((await call("/auth/login/verify", authResponse, "POST", authHeaders)).status).toBe(400);
  webauthn.verifyAuthenticationResponse.mockRejectedValueOnce(new Error("signature"));
  expect(await result(await call("/auth/login/verify", authResponse, "POST", authHeaders))).toEqual(
    { status: 400, body: { error: "PASSKEY_INVALID" } },
  );
  webauthn.verifyAuthenticationResponse.mockResolvedValueOnce({ verified: false });
  expect((await call("/auth/login/verify", authResponse, "POST", authHeaders)).status).toBe(400);
  accounts.advanceCounter.mockResolvedValueOnce(undefined);
  expect(await result(await call("/auth/login/verify", authResponse, "POST", authHeaders))).toEqual(
    { status: 409, body: { error: "AUTH_RETRY" } },
  );
  expect(accounts.startSession).not.toHaveBeenCalled();
});

it("refuses reauthentication with another account or session and updates only the bound session", async () => {
  authentication();
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId: crypto.randomUUID(),
    sessionId: session.id,
  });
  expect((await call("/auth/reauth/verify", authResponse, "POST", authHeaders)).status).toBe(400);
  accounts.consumeChallenge.mockResolvedValueOnce({ userId, sessionId: "other-session" });
  expect((await call("/auth/reauth/verify", authResponse, "POST", authHeaders)).status).toBe(400);
  expect(
    await result(await call("/auth/reauth/verify", authResponse, "POST", authHeaders)),
  ).toEqual({ status: 200, body: { ok: true } });
  expect(accounts.reauthenticate).toHaveBeenCalledWith(session.id);
  expect(accounts.startSession).not.toHaveBeenCalled();
});

it("replaces the previous session for known approved devices", async () => {
  authentication();
  accounts.deviceByToken.mockResolvedValue({ id: deviceId, status: "approved" });
  expect(await result(await call("/auth/login/verify", authResponse, "POST", authHeaders))).toEqual(
    { status: 200, body: { userId, deviceId, approved: true } },
  );
  expect(accounts.advanceCounter).toHaveBeenCalledWith("credential-id", 1, 2);
  expect(webauthn.verifyAuthenticationResponse).toHaveBeenCalledWith(
    expect.objectContaining({
      credential: {
        id: "credential-id",
        publicKey: new Uint8Array([251, 255]),
        counter: 1,
        transports: ["internal"],
      },
      requireUserVerification: true,
    }),
  );
  expect(accounts.removeSession).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{64}$/));
  expect(accounts.startSession).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      deviceId,
      id: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    }),
  );
  expect(accounts.startSession).toHaveBeenCalledTimes(1);
});

it("allows a revoked browser to log in as a new pending device without restoring its approval", async () => {
  authentication();
  const replacement = crypto.randomUUID();
  accounts.deviceByToken.mockResolvedValue({ id: deviceId, status: "revoked" });
  accounts.addDevice.mockResolvedValue({ id: replacement, status: "pending" });
  expect(await result(await call("/auth/login/verify", authResponse, "POST", authHeaders))).toEqual(
    { status: 200, body: { userId, deviceId: replacement, approved: false } },
  );
  expect(accounts.addDevice).toHaveBeenCalledWith(
    expect.objectContaining({ userId, status: "pending" }),
  );
  expect(accounts.startSession).toHaveBeenCalledWith(
    expect.objectContaining({ deviceId: replacement }),
  );
  expect(accounts.changeDevice).not.toHaveBeenCalled();
  expect(cookies()).toMatch(/veylo_device=[A-Za-z0-9_-]{43}/);
});

it("creates pending devices when no cookie is present and fails if persistence cannot create one", async () => {
  authentication();
  accounts.addDevice
    .mockResolvedValueOnce({ id: deviceId, status: "pending" })
    .mockResolvedValueOnce(undefined);
  const response = await call("/auth/login/verify", authResponse, "POST", {
    Cookie: "veylo_challenge=x",
    "User-Agent": chromeUserAgent,
  });
  expect(await result(response.clone())).toEqual({
    status: 200,
    body: { userId, deviceId, approved: false },
  });
  expect(cookies()).toContain("veylo_device=");
  expect(accounts.addDevice).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      status: "pending",
      name: "Windows · Chrome 142.0.0.0",
      tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    }),
  );
  expect(accounts.removeSession).not.toHaveBeenCalled();
  expect((await call("/auth/login/verify", authResponse, "POST", authHeaders)).status).toBe(500);
  expect(accounts.addDevice).toHaveBeenLastCalledWith(
    expect.objectContaining({ name: "OS不明 · ブラウザ不明" }),
  );
});

it.each(["SESSION_EXPIRED", "REAUTH_REQUIRED"])(
  "reports %s when authorization expires before attachment storage",
  async (error) => {
    const item = encryptedItem({ vaultId: bundle.vaults[0].id });
    const asset = {
      id: item.id,
      vaultId: item.vaultId,
      keyVersion: 1,
      wrappedKey: item.wrappedKey,
      content: item.content,
    };
    accounts.assertAuthorized.mockRejectedValueOnce(new Error(error));
    expect(await result(await call(`/files/${asset.id}`, asset, "PUT"))).toEqual({
      status: error === "SESSION_EXPIRED" ? 401 : 403,
      body: { error },
    });
    expect(files.put).not.toHaveBeenCalled();
  },
);

it("accepts an identical concurrently registered attachment and preserves its R2 object", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  const objectKey = `${userId}/${item.id}`;
  accounts.attachment.mockResolvedValue({ vaultId: item.vaultId, objectKey });
  accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
  files.get.mockResolvedValue({ text: async () => JSON.stringify(asset) });
  expect((await call(`/files/${item.id}`, asset, "PUT")).status).toBe(200);
  expect(files.put).not.toHaveBeenCalled();
  expect(files.delete).not.toHaveBeenCalled();
});
