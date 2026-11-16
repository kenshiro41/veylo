import type { D1Database } from "@cloudflare/workers-types";
import { pageSocketMessageSchema, eventSchema } from "../packages/shared/src/index";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { tokenHash } from "../packages/auth/src/index";
import { encryptedItem } from "../tests/fixtures/encrypted";
import legacy from "../tests/fixtures/legacy-backup.json";
import { humanCookie } from "../tests/fixtures/human";

const origin = "https://vault.example.org";
const pageId = crypto.randomUUID();
let runtime: Miniflare;
let db: D1Database;
let peerDevice: string;
const runtimeLogs: string[] = [];

beforeAll(async () => {
  const config = Bun.JSONC.parse(
    await Bun.file(new URL("../apps/web/wrangler.prod.jsonc", import.meta.url)).text(),
  ) as {
    compatibility_date: string;
    compatibility_flags: string[];
    ratelimits: { name: string; namespace_id: string; simple: { limit: number; period: 60 } }[];
  };
  const build = await Bun.build({
    entrypoints: [new URL("../apps/api/src/index.ts", import.meta.url).pathname],
    target: "browser",
    format: "esm",
  });
  if (!build.success) throw new AggregateError(build.logs, "Worker bundle failed");
  runtime = new Miniflare({
    handleStructuredLogs: (log) => runtimeLogs.push(log.message),
    workers: [
      {
        config: {
          name: "veylo-runtime-test",
          compatibilityDate: config.compatibility_date,
          compatibilityFlags: config.compatibility_flags,
          limits: { subrequests: 50 },
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents: await build.outputs[0].text() } },
          },
          exports: { PageRoom: { type: "durable-object", storage: "sqlite" } },
          env: {
            APP_ORIGIN: { type: "json", value: origin },
            RP_ID: { type: "json", value: new URL(origin).hostname },
            TURNSTILE_SITE_KEY: { type: "json", value: "0x4runtime-test" },
            TURNSTILE_SECRET_KEY: { type: "json", value: "runtime-test-secret" },
            DB: { type: "d1", id: "runtime-test" },
            FILES: { type: "r2", name: "runtime-test" },
            PAGES: { type: "durable-object", worker: "veylo-runtime-test", exportName: "PageRoom" },
            ...Object.fromEntries(
              config.ratelimits.map((binding) => [
                binding.name,
                {
                  type: "rate-limit" as const,
                  namespace: binding.namespace_id,
                  simple: binding.simple,
                },
              ]),
            ),
          },
        },
      },
    ],
  });
  db = (await runtime.getD1Database("DB")) as unknown as D1Database;
  for (const name of ["0000_young_marrow.sql", "0001_atomic_events.sql", "0002_workspaces.sql"]) {
    const sql = await Bun.file(
      new URL(`../packages/db/migrations/${name}`, import.meta.url),
    ).text();
    for (const statement of sql.split("--> statement-breakpoint"))
      if (statement.trim()) await db.prepare(statement).run();
  }
  await db.batch([
    db
      .prepare("INSERT INTO users (id, bundle, created_at) VALUES (?, ?, ?)")
      .bind(legacy.bundle.id, JSON.stringify(legacy.bundle), Date.now()),
    db
      .prepare(
        "INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES (?, ?, 'notes', 1, ?)",
      )
      .bind(legacy.bundle.vaults[0].id, legacy.bundle.id, Date.now()),
  ]);
  for (const token of ["owner-token", "peer-token"]) {
    const deviceId = crypto.randomUUID();
    peerDevice = deviceId;
    await db.batch([
      db
        .prepare(
          "INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at) VALUES (?, ?, ?, 'runtime-test', 'approved', ?, ?)",
        )
        .bind(deviceId, legacy.bundle.id, deviceId, Date.now(), Date.now()),
      db
        .prepare(
          "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(
          await tokenHash(token),
          legacy.bundle.id,
          deviceId,
          Date.now() + 600000,
          Date.now(),
          Date.now(),
        ),
    ]);
  }
}, 30000);

afterAll(async () => {
  await runtime?.dispose();
});

async function request(
  path: string,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
  verified = true,
) {
  return runtime.dispatchFetch(`${origin}/api${path}`, {
    ...init,
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Veylo-Request": "1",
      ...init.headers,
      Cookie: `${init.headers?.Cookie ?? "__Host-veylo_session=owner-token"}; ${verified ? await humanCookie("runtime-test-secret") : ""}`,
    },
  });
}

test("workerd serves the API and generates WebAuthn challenges with Secure cookies", async () => {
  expect(await (await request("/health")).json()).toEqual({ ok: true });
  const options = await request("/auth/login/options", { method: "POST", body: "{}" });
  expect(options.status).toBe(200);
  expect(options.headers.get("Set-Cookie")).toContain("__Host-veylo_challenge=");
  expect(options.headers.get("Set-Cookie")).toContain("Secure");
  expect(await options.json()).toMatchObject({ rpId: new URL(origin).hostname });
  expect(
    (
      await request("/auth/login/options", {
        method: "POST",
        body: "{}",
        headers: { Origin: "https://other.example.org" },
      })
    ).status,
  ).toBe(403);
});

test("workerd denies unverified and forged requests even with a valid account session", async () => {
  const challenges = () =>
    db.prepare("SELECT count(*) AS count FROM auth_challenges").first("count");
  const before = await challenges();
  for (const path of [
    "/auth/login/options",
    "/auth/register/verify",
    "/sync",
    "/keys",
    `/pages/${pageId}/socket`,
  ]) {
    const response = await request(path, { method: "POST", body: "{}" }, false);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "TURNSTILE_REQUIRED",
      sitekey: "0x4runtime-test",
    });
  }
  expect(await challenges()).toBe(before);
  const forged = await humanCookie("attacker-key");
  expect(
    (
      await request(
        "/keys",
        { headers: { Cookie: `__Host-veylo_session=owner-token; ${forged}` } },
        false,
      )
    ).status,
  ).toBe(403);
  const expired = await humanCookie("runtime-test-secret", true, Date.now() - 1);
  expect(
    (
      await request(
        "/keys",
        { headers: { Cookie: `__Host-veylo_session=owner-token; ${expired}` } },
        false,
      )
    ).status,
  ).toBe(403);
  expect((await request("/keys")).status).toBe(200);
});

test.each(["register", "login", "reauth"])(
  "HTTPS %s verification consumes its challenge and expires its Secure cookie",
  async (purpose) => {
    const options = await request(`/auth/${purpose}/options`, {
      method: "POST",
      body: JSON.stringify(purpose === "register" ? { bundleId: crypto.randomUUID() } : {}),
    });
    expect(options.status).toBe(200);
    const challenge = options.headers.get("Set-Cookie")!.split(";")[0];
    const init = {
      method: "POST",
      body: "null",
      headers: { Cookie: `__Host-veylo_session=owner-token; ${challenge}` },
    };
    const verification = await request(`/auth/${purpose}/verify`, init);
    expect(verification.status).toBe(400);
    expect(await verification.json()).toEqual({ error: "INVALID_REQUEST" });
    const expired = verification.headers.get("Set-Cookie")!;
    for (const attribute of ["__Host-veylo_challenge=;", "Max-Age=0", "Path=/", "Secure"])
      expect(expired).toContain(attribute);
    const replay = await request(`/auth/${purpose}/verify`, init);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "CHALLENGE_EXPIRED" });
  },
);

async function connect(token: string) {
  const response = await request(`/pages/${pageId}/socket`, {
    headers: { Upgrade: "websocket", Cookie: `__Host-veylo_session=${token}` },
  });
  expect(response.status).toBe(101);
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  const socket = response.webSocket!;
  socket.accept();
  return socket;
}
function eventMessage(message: string) {
  const parsed = pageSocketMessageSchema.parse(JSON.parse(message));
  if (parsed.type === "error") throw new Error("Expected a sync event");
  return parsed.event;
}
function errorMessage(message: string) {
  const parsed = pageSocketMessageSchema.parse(JSON.parse(message));
  if (parsed.type !== "error") throw new Error("Expected a sync error");
  return parsed;
}
function receive(socket: Awaited<ReturnType<typeof connect>>, type: string) {
  return new Promise<string>((resolve) => {
    const listener = (event: { data: unknown }) => {
      const data = String(event.data);
      if (
        (data === "pong" ? "pong" : pageSocketMessageSchema.parse(JSON.parse(data)).type) !== type
      )
        return;
      socket.removeEventListener("message", listener);
      resolve(data);
    };
    socket.addEventListener("message", listener);
  });
}

test("native WebSockets persist, replay, hibernate and reject revoked peers", async () => {
  const owner = await connect("owner-token");
  const peer = await connect("peer-token");
  try {
    const item = encryptedItem({ id: pageId, vaultId: legacy.bundle.vaults[0].id });
    const mutation = { id: item.revisionId, baseVersion: 0, item };
    const ack = receive(owner, "ack");
    const event = receive(peer, "event");
    owner.send(JSON.stringify(mutation));
    const saved = eventMessage(await ack);
    expect(saved).toMatchObject({ version: 1, item });
    expect(eventMessage(await event)).toEqual(saved);

    await runtime.unsafeEvictDurableObject("veylo-runtime-test", "PageRoom", {
      name: `${legacy.bundle.id}:${pageId}`,
      webSockets: "hibernate",
    });
    const pong = receive(owner, "pong");
    owner.send("ping");
    expect(await pong).toBe("pong");
    const replay = receive(owner, "ack");
    owner.send(JSON.stringify(mutation));
    expect(eventMessage(await replay)).toEqual(saved);
    expect(await db.prepare("SELECT count(*) AS count FROM sync_events").first("count")).toBe(1);

    const updated = { ...item, revisionId: crypto.randomUUID() };
    const notification = receive(peer, "event");
    const response = await request("/sync", {
      method: "POST",
      body: JSON.stringify({ id: updated.revisionId, baseVersion: 1, item: updated }),
    });
    expect(response.status).toBe(200);
    expect(eventMessage(await notification)).toEqual(eventSchema.parse(await response.json()));

    await db.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?").bind(peerDevice).run();
    const closed = new Promise<number>((resolve) =>
      peer.addEventListener("close", (event) => resolve(event.code), { once: true }),
    );
    const next = { ...item, revisionId: crypto.randomUUID() };
    const finalAck = receive(owner, "ack");
    owner.send(JSON.stringify({ id: next.revisionId, baseVersion: 2, item: next }));
    expect(eventMessage(await finalAck).version).toBe(3);
    expect(await closed).toBe(1008);
  } finally {
    owner.close(1000);
    peer.close(1000);
  }
}, 15000);

test("a D1 trigger failure rolls back the write without ACK and the same mutation can retry", async () => {
  const before = await db
    .prepare("SELECT revision_id, version FROM items WHERE id = ?")
    .bind(pageId)
    .first<{ revision_id: string; version: number }>();
  const count = () => db.prepare("SELECT count(*) AS count FROM sync_events").first("count");
  const events = await count();
  const item = encryptedItem({ id: pageId, vaultId: legacy.bundle.vaults[0].id });
  const mutation = { id: item.revisionId, baseVersion: before!.version, item };
  await db
    .prepare(`CREATE TRIGGER review_write_failure BEFORE INSERT ON sync_events
    WHEN NEW.mutation_id = '${mutation.id}' BEGIN
      SELECT RAISE(ABORT, 'injected durable write failure');
    END`)
    .run();
  const socket = await connect("owner-token");
  try {
    const logStart = runtimeLogs.length;
    const response = await request("/sync", { method: "POST", body: JSON.stringify(mutation) });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "REQUEST_FAILED" });
    const failure = receive(socket, "error");
    socket.send(JSON.stringify(mutation));
    expect(JSON.parse(await failure)).toMatchObject({ type: "error", status: 500 });
    const logged = runtimeLogs.slice(logStart).join("\n");
    expect(logged).toContain("API_REQUEST_FAILED");
    expect(logged).toContain("WS_SYNC_FAILED");
    for (const value of [
      "Failed query",
      "params:",
      "injected durable write failure",
      legacy.bundle.id,
      pageId,
      item.content.data,
    ])
      expect(logged).not.toContain(value);
    expect(await count()).toBe(events);
    expect(
      await db.prepare("SELECT revision_id, version FROM items WHERE id = ?").bind(pageId).first(),
    ).toEqual(before);
    expect(
      await db
        .prepare("SELECT count(*) AS count FROM item_revisions WHERE id = ?")
        .bind(mutation.id)
        .first("count"),
    ).toBe(0);
    await db.prepare("DROP TRIGGER review_write_failure").run();
    const ack = receive(socket, "ack");
    socket.send(JSON.stringify(mutation));
    expect(eventMessage(await ack)).toMatchObject({ version: before!.version + 1, item });
    expect(await count()).toBe(Number(events) + 1);
  } finally {
    await db.prepare("DROP TRIGGER IF EXISTS review_write_failure").run();
    socket.close();
  }
});

test("different accounts share only their joined workspace over HTTP, R2 and WebSocket", async () => {
  const memberId = crypto.randomUUID();
  const memberVault = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const memberBundle = {
    ...legacy.bundle,
    id: memberId,
    vaults: [{ ...legacy.bundle.vaults[0], id: memberVault }],
  };
  await db.batch([
    db
      .prepare("INSERT INTO users (id, bundle, created_at) VALUES (?, ?, ?)")
      .bind(memberId, JSON.stringify(memberBundle), Date.now()),
    db
      .prepare(
        "INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES (?, ?, 'notes', 1, ?)",
      )
      .bind(memberVault, memberId, Date.now()),
    db
      .prepare(
        "INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at) VALUES (?, ?, ?, 'member', 'approved', ?, ?)",
      )
      .bind(deviceId, memberId, deviceId, Date.now(), Date.now()),
    db
      .prepare(
        "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(
        await tokenHash("member-token"),
        memberId,
        deviceId,
        Date.now() + 600000,
        Date.now(),
        Date.now(),
      ),
  ]);
  const memberHeaders = { Cookie: "__Host-veylo_session=member-token" };
  const workspaceId = crypto.randomUUID();
  const envelope = legacy.bundle.vaults[0].master;
  const access = { vaultId: legacy.bundle.vaults[0].id, keyVersion: 1, wrappedKey: envelope };
  const workspace = { id: workspaceId, ownerId: legacy.bundle.id, metadata: envelope, access };
  expect(
    (await request("/workspaces", { method: "POST", body: JSON.stringify(workspace) })).status,
  ).toBe(201);
  expect((await request(`/sync?workspace=${workspaceId}`, { headers: memberHeaders })).status).toBe(
    404,
  );
  const id = crypto.randomUUID();
  const token = "A".repeat(43);
  expect(
    (
      await request(`/workspaces/${workspaceId}/invitations`, {
        method: "POST",
        body: JSON.stringify({ id, token, encryptedKey: envelope }),
      })
    ).status,
  ).toBe(201);
  const join = { id, token, access: { ...access, vaultId: memberVault } };
  expect(
    (
      await request("/workspaces/join", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify(join),
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await request("/workspaces/join", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify(join),
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await request(`/workspaces/${workspaceId}`, {
        method: "PUT",
        headers: memberHeaders,
        body: JSON.stringify({ metadata: envelope }),
      })
    ).status,
  ).toBe(403);

  const sharedPage = crypto.randomUUID();
  const sockets = [];
  for (const sessionToken of ["owner-token", "member-token"]) {
    const response = await request(`/pages/${sharedPage}/socket?workspace=${workspaceId}`, {
      headers: { Upgrade: "websocket", Cookie: `__Host-veylo_session=${sessionToken}` },
    });
    expect(response.status).toBe(101);
    response.webSocket!.accept();
    sockets.push(response.webSocket!);
  }
  const [owner, member] = sockets;
  try {
    const item = encryptedItem({ id: sharedPage, vaultId: workspaceId });
    const ack = receive(member, "ack");
    const event = receive(owner, "event");
    member.send(JSON.stringify({ id: item.revisionId, baseVersion: 0, item }));
    expect(eventMessage(await ack).item).toEqual(item);
    expect(eventMessage(await event).item).toEqual(item);
    const shared = (await (
      await request(`/sync?workspace=${workspaceId}`, { headers: memberHeaders })
    ).json()) as { events: { item: unknown }[] };
    expect(shared.events.map((e) => e.item)).toEqual([item]);
    const personal = (await (await request("/sync", { headers: memberHeaders })).json()) as {
      events: unknown[];
    };
    expect(personal.events).toEqual([]);
    const asset = {
      id: crypto.randomUUID(),
      vaultId: workspaceId,
      keyVersion: 1,
      wrappedKey: envelope,
      content: envelope,
    };
    expect(
      (
        await request(`/files/${asset.id}`, {
          method: "PUT",
          headers: memberHeaders,
          body: JSON.stringify(asset),
        })
      ).status,
    ).toBe(200);
    expect(await (await request(`/files/${asset.id}`)).json()).toEqual(asset);
    const rejected = receive(member, "error");
    const wrong = { ...item, vaultId: memberVault, revisionId: crypto.randomUUID() };
    member.send(JSON.stringify({ id: wrong.revisionId, baseVersion: 1, item: wrong }));
    expect(errorMessage(await rejected).status).toBe(403);

    const unused = { id: crypto.randomUUID(), token: "B".repeat(43), encryptedKey: envelope };
    expect(
      (
        await request(`/workspaces/${workspaceId}/invitations`, {
          method: "POST",
          body: JSON.stringify(unused),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await request(`/workspaces/${workspaceId}/stop-sharing`, {
          method: "POST",
          body: JSON.stringify({ access, metadata: envelope, baseVersion: 1 }),
        })
      ).status,
    ).toBe(200);
    for (const path of [`/sync?workspace=${workspaceId}`, `/files/${asset.id}`])
      expect((await request(path, { headers: memberHeaders })).status).toBe(404);
    expect(
      (
        await request(`/pages/${sharedPage}/socket?workspace=${workspaceId}`, {
          headers: { ...memberHeaders, Upgrade: "websocket" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await request("/workspaces/join", {
          method: "POST",
          headers: memberHeaders,
          body: JSON.stringify({ ...join, id: unused.id, token: unused.token }),
        })
      ).status,
    ).toBe(409);
    const stale = { ...item, revisionId: crypto.randomUUID() };
    expect(
      (
        await request("/sync", {
          method: "POST",
          body: JSON.stringify({ id: stale.revisionId, baseVersion: 1, item: stale }),
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await request("/sync", {
          method: "POST",
          headers: memberHeaders,
          body: JSON.stringify({ id: stale.revisionId, baseVersion: 1, item: stale }),
        })
      ).status,
    ).toBe(404);
    const closed = new Promise<number>((resolve) =>
      member.addEventListener("close", (event) => resolve(event.code), { once: true }),
    );
    const fresh = { ...item, keyVersion: 2, revisionId: crypto.randomUUID() };
    const nextAck = receive(owner, "ack");
    owner.send(JSON.stringify({ id: fresh.revisionId, baseVersion: 1, item: fresh }));
    expect(eventMessage(await nextAck)).toMatchObject({ item: fresh, version: 2 });
    expect(await closed).toBe(1008);
    const renewed = { ...unused, id: crypto.randomUUID(), keyVersion: 2 };
    expect(
      (
        await request(`/workspaces/${workspaceId}/invitations`, {
          method: "POST",
          body: JSON.stringify(renewed),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await request("/workspaces/join", {
          method: "POST",
          headers: memberHeaders,
          body: JSON.stringify({ ...join, id: renewed.id, token: renewed.token }),
        })
      ).status,
    ).toBe(200);
    expect(
      (await request(`/sync?workspace=${workspaceId}`, { headers: memberHeaders })).status,
    ).toBe(200);
  } finally {
    owner.close(1000);
    member.close(1000);
  }
}, 15000);
