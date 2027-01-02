import { beforeEach, expect, it, vi } from "vite-plus/test";
import server from "@/server";
import { workerEnv } from "../../../tests/fixtures/cloudflare";
const handlers = vi.hoisted(() => ({
  html: vi.fn<(request: Request, options: { context: { nonce: string } }) => Promise<Response>>(),
  api: vi.fn(),
  scheduled: vi.fn(),
}));
vi.mock("@tanstack/react-start/server-entry", () => ({ default: { fetch: handlers.html } }));
vi.mock("@veylo/api", () => ({ app: { fetch: handlers.api }, scheduled: handlers.scheduled }));
beforeEach(() => {
  handlers.html
    .mockReset()
    .mockResolvedValue(
      new Response("html", { headers: { "Content-Type": "text/html; charset=utf-8" } }),
    );
  handlers.api.mockReset().mockResolvedValue(Response.json({ ok: true }));
});
const env = (origin: string) => workerEnv({ APP_ORIGIN: origin });
const context = { props: {}, waitUntil: vi.fn(), passThroughOnException: vi.fn() };
it("exports the API's scheduled handler on the deployed worker", () => {
  expect(server.scheduled).toBe(handlers.scheduled);
});
it.for(["/api", "/api/me"])("delegates %s with the original bindings and context", async (path) => {
  const request = new Request(`https://vault.example.org${path}`);
  const bindings = env("https://vault.example.org");
  const response = await server.fetch(request, bindings, context);
  expect(await response.json()).toStrictEqual({ ok: true });
  expect(handlers.api).toHaveBeenCalledExactlyOnceWith(request, bindings, context);
  expect(handlers.html).not.toHaveBeenCalled();
});
it("sets production security headers and a fresh nonce matching the rendering context", async () => {
  const bindings = env("https://vault.example.org");
  const a = await server.fetch(new Request(bindings.APP_ORIGIN), bindings, context);
  const b = await server.fetch(new Request(bindings.APP_ORIGIN), bindings, context);
  const nonceA = handlers.html.mock.calls[0][1].context.nonce;
  const nonceB = handlers.html.mock.calls[1][1].context.nonce;
  expect(nonceA).not.toBe(nonceB);
  expect(atob(nonceA)).toHaveLength(24);
  expect(a.headers.get("Content-Security-Policy")).toContain(
    `script-src 'self' 'nonce-${nonceA}';`,
  );
  expect(a.headers.get("Content-Security-Policy")).not.toContain("'wasm-unsafe-eval'");
  expect(a.headers.get("Content-Security-Policy")).toContain(
    "frame-src https://verify-vault.example.org;",
  );
  expect(b.headers.get("Content-Security-Policy")).toContain(`'nonce-${nonceB}'`);
  expect(a.headers.get("Content-Security-Policy")).not.toContain("'unsafe-eval'");
  expect(a.headers.get("Content-Security-Policy")).toContain(
    "connect-src 'self' wss://vault.example.org;",
  );
  const withPostHog = await server.fetch(
    new Request(bindings.APP_ORIGIN),
    { ...bindings, POSTHOG_HOST: "https://us.i.posthog.com" },
    context,
  );
  expect(withPostHog.headers.get("Content-Security-Policy")).toContain(
    "connect-src 'self' wss://vault.example.org https://us.i.posthog.com;",
  );
  expect(withPostHog.headers.get("Content-Security-Policy")).not.toContain(
    "script-src 'self' https://us.i.posthog.com",
  );
  expect(a.headers.get("Strict-Transport-Security")).toBe("max-age=31536000; includeSubDomains");
  expect(a.headers.get("Cache-Control")).toBe("no-store");
  expect(a.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(a.headers.get("X-Frame-Options")).toBe("DENY");
  expect(a.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(a.headers.get("Permissions-Policy")).toBe("camera=(self), microphone=(), geolocation=()");
});
it.for(["http://localhost:4317", "http://127.0.0.1:4317"])(
  "permits development sockets only on %s",
  async (origin) => {
    const response = await server.fetch(new Request(origin), env(origin), context);
    expect(response.headers.get("Content-Security-Policy")).toContain(
      "'unsafe-eval' 'unsafe-inline'",
    );
    expect(response.headers.get("Content-Security-Policy")).toContain(
      origin.replace(/^http/, "ws"),
    );
    expect(response.headers.has("Strict-Transport-Security")).toBe(false);
  },
);
it("preserves non-HTML responses, status codes and cache directives", async () => {
  handlers.html.mockResolvedValueOnce(
    new Response("asset", {
      status: 201,
      statusText: "Created",
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" },
    }),
  );
  const response = await server.fetch(
    new Request("https://vault.example.org/asset"),
    env("https://vault.example.org"),
    context,
  );
  expect(response.status).toBe(201);
  expect(response.statusText).toBe("Created");
  expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
  expect(await response.text()).toBe("asset");
  handlers.html.mockResolvedValueOnce(
    new Response(null, { status: 302, headers: { Location: "/" } }),
  );
  expect(
    (
      await server.fetch(
        new Request("https://vault.example.org/redirect"),
        env("https://vault.example.org"),
        context,
      )
    ).headers.get("Location"),
  ).toBe("/");
});

it("acknowledges sync notification queue batches and rejects unexpected queues", () => {
  const ackAll = vi.fn();
  const makeBatch = (queue: string): Parameters<typeof server.queue>[0] => ({
    queue,
    messages: [],
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    ackAll,
    retryAll: vi.fn(),
  });
  server.queue(makeBatch("veylo-sync-notifications"));
  expect(ackAll).toHaveBeenCalledTimes(1);
  expect(() => server.queue(makeBatch("unexpected-queue"))).toThrow("UNEXPECTED_QUEUE");
});

it("rewrites /s/ and /device-approval to / and sets X-Robots-Tag on shared links", async () => {
  const bindings = env("https://vault.example.org");
  const sharedRes = await server.fetch(
    new Request("https://vault.example.org/s/token-123"),
    bindings,
    context,
  );
  expect(sharedRes.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
  expect(new URL(handlers.html.mock.calls[0][0].url).pathname).toBe("/");

  const approvalRes = await server.fetch(
    new Request("https://vault.example.org/device-approval"),
    bindings,
    context,
  );
  expect(approvalRes.headers.get("X-Robots-Tag")).toBeNull();
  expect(new URL(handlers.html.mock.calls[1][0].url).pathname).toBe("/");
});
