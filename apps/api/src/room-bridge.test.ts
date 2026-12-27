import type { Request as WorkerRequest } from "@cloudflare/workers-types";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { unusedDatabase } from "../../../tests/fixtures/cloudflare";
import type { AppEnv, Env, Session } from "./context";
import {
  notifyRoomBestEffort,
  postRoomNotification,
  type RoomNamespace,
  upgradeRoomSocket,
} from "./room-bridge";

const APP_ORIGIN = "https://veylo.example";
const SESSION: Session = {
  id: "session-secret-token-id",
  userId: "user-1",
  deviceId: "device-1",
  expiresAt: 1_900_000_000_000,
  reauthAt: 1_899_999_000_000,
  createdAt: 1_899_990_000_000,
  credentialId: null,
  lastActivityAt: null,
  familyId: null,
  managementId: crypto.randomUUID(),
};

function createTestApp(
  pagesFetch: (request: WorkerRequest) => Promise<Response>,
  resolveTarget: Parameters<typeof upgradeRoomSocket>[1],
) {
  const idFromName = vi.fn((name: string) => `id:${name}`);
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("session", SESSION);
    c.set("approved", true);
    c.set("correlationId", "corr-123");
    c.set("startedAt", Date.now());
    await next();
  });
  app.get("/ws", (c) => upgradeRoomSocket(c, resolveTarget));
  const env: Env = {
    DB: unusedDatabase,
    FILES: {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    },
    PAGES: {
      idFromName,
      get: vi.fn(() => ({ fetch: pagesFetch })),
    },
    APP_ORIGIN,
    RP_ID: "veylo.example",
    TURNSTILE_SITE_KEY: "",
    TURNSTILE_SECRET_KEY: "",
  };
  return { app, env, idFromName };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("room-bridge", () => {
  it("enforces Origin before Upgrade and rejects non-websocket upgrades with 426", async () => {
    const pagesFetch = vi.fn<(request: WorkerRequest) => Promise<Response>>();
    const resolveTarget = vi.fn(() => ({ room: "room-a", path: "/page-1" }));
    const { app, env } = createTestApp(pagesFetch, resolveTarget);

    const badOrigin = await app.request(
      "https://veylo.example/ws",
      { headers: { Origin: "https://evil.example", Upgrade: "websocket" } },
      env,
    );
    expect(badOrigin.status).toBe(403);
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(pagesFetch).not.toHaveBeenCalled();

    const nonUpgrade = await app.request(
      "https://veylo.example/ws",
      { headers: { Origin: APP_ORIGIN } },
      env,
    );
    expect(nonUpgrade.status).toBe(426);
    await expect(nonUpgrade.json()).resolves.toEqual({ error: "WEBSOCKET_REQUIRED" });
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(pagesFetch).not.toHaveBeenCalled();
  });

  it("forwards trusted session headers without allowing overrides, preserves response headers, and logs without secrets", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const logSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const pagesFetch = vi.fn(async (req: WorkerRequest) => {
      expect(req.url).toBe("https://page.internal/devices");
      expect(req.headers.get("Upgrade")).toBe("websocket");
      expect(req.headers.get("X-Veylo-Session")).toBe(SESSION.id);
      expect(req.headers.get("X-Veylo-User")).toBe(SESSION.userId);
      expect(req.headers.get("X-Veylo-Session-Expires")).toBe(String(SESSION.expiresAt));
      expect(req.headers.get("X-Veylo-Device-Role")).toBe("approved");
      return new Response(null, { status: 200, headers: { "X-Room": "ok" } });
    });

    const { app, env, idFromName } = createTestApp(pagesFetch, () => ({
      room: "devices:user-1",
      path: "/devices",
      headers: {
        "X-Veylo-Device-Role": "approved",
        "x-veylo-session": "spoofed-session-lower",
        "X-Veylo-Session": "spoofed-session",
        "X-VEYLO-USER": "spoofed-user-upper",
        "x-veylo-session-expires": "0",
        upgrade: "h2c",
      },
    }));

    const res = await app.request(
      "https://veylo.example/ws?reconnect=1",
      { headers: { Origin: APP_ORIGIN, Upgrade: "WebSocket" } },
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Room")).toBe("ok");
    expect(idFromName).toHaveBeenCalledExactlyOnceWith("devices:user-1");

    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = String(logSpy.mock.calls[0]?.[0] ?? "");
    expect(logged).toContain('"operation":"ws_connect"');
    expect(logged).toContain('"reconnect":true');
    expect(logged).not.toContain(SESSION.id);
    expect(logged).not.toContain(SESSION.userId);
  });

  it("sends internal room notifications and honors per-feature failure contracts", async () => {
    const fetchMock = vi
      .fn<(req: WorkerRequest) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockRejectedValueOnce(new Error("do unavailable"));
    const idFromName = vi.fn((name: string) => name);
    const rooms: RoomNamespace<string> = {
      idFromName,
      get: vi.fn(() => ({ fetch: fetchMock })),
    };

    const okRes = await postRoomNotification(rooms, {
      room: "devices:u1",
      path: "/devices",
      body: { type: "devices" },
    });
    expect(okRes.status).toBe(200);
    const sentReq = fetchMock.mock.calls[0][0];
    expect(sentReq.method).toBe("POST");
    expect(sentReq.url).toBe("https://page.internal/devices");
    await expect(sentReq.text()).resolves.toBe('{"type":"devices"}');

    const onFailure = vi.fn();
    await notifyRoomBestEffort(rooms, {
      room: "personal:u1",
      path: "/personal",
      body: { cursor: 1 },
      ignoreStatuses: [403],
      onFailure,
    });
    expect(onFailure).not.toHaveBeenCalled();

    await notifyRoomBestEffort(rooms, {
      room: "personal:u1",
      path: "/personal",
      body: { type: "workspace" },
      onFailure,
    });
    expect(onFailure).toHaveBeenCalledTimes(1);

    await notifyRoomBestEffort(rooms, {
      room: "personal:u1",
      path: "/personal",
      body: { cursor: 2 },
      ignoreStatuses: [403],
      onFailure,
    });
    expect(onFailure).toHaveBeenCalledTimes(2);

    await notifyRoomBestEffort(rooms, {
      room: "personal:u1",
      path: "/personal",
      body: { cursor: 3 },
      onFailure,
    });
    expect(onFailure).toHaveBeenCalledTimes(3);
  });
});
