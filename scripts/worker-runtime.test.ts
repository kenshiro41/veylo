const count = () => db.prepare("SELECT count(*) AS count FROM sync_events").first("count");
const challenges = () => db.prepare("SELECT count(*) AS count FROM auth_challenges").first("count");
import {
  registerFixtureHooks,
  origin,
  pageId,
  runtime,
  db,
  peerDevice,
  runtimeLogs,
  request,
  connect,
  eventMessage,
  receive,
} from "./worker-runtime.fixture";
import { requireValue } from "../tests/fixtures/required";
import { eventSchema, pageSocketMessageSchema, pullSchema } from "../packages/shared/src/index";
import { expect, test } from "bun:test";
import { encryptedItem } from "../tests/fixtures/encrypted";
import legacy from "../tests/fixtures/legacy-backup.json";
import { humanCookie } from "../tests/fixtures/human";
import { tokenHash } from "../packages/auth/src/index";
registerFixtureHooks();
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
test("workerd only upgrades authenticated, same-origin, verified connections", async () => {
  const upgrade = { Upgrade: "websocket" };
  const expired = await humanCookie("runtime-test-secret", true, Date.now() - 1);
  for (const [headers, verified, status] of [
    [{ ...upgrade, Cookie: "" }, true, 401],
    [{ ...upgrade, Origin: "https://other.example.org" }, true, 403],
    [{ ...upgrade, Cookie: `__Host-veylo_session=owner-token; ${expired}` }, false, 403],
  ] as const) {
    const response = await request("/sync/socket", { headers }, verified);
    expect(response.status).toBe(status);
    expect(response.webSocket).toBeFalsy();
  }
});
test.each(["register", "login", "reauth"])(
  "HTTPS %s verification consumes its challenge and expires its Secure cookie",
  async (purpose) => {
    const options = await request(`/auth/${purpose}/options`, {
      method: "POST",
      body: JSON.stringify(purpose === "register" ? { bundleId: crypto.randomUUID() } : {}),
    });
    expect(options.status).toBe(200);
    const challenge = requireValue(options.headers.get("Set-Cookie")).split(";")[0];
    const init = {
      method: "POST",
      body: "null",
      headers: { Cookie: `__Host-veylo_session=owner-token; ${challenge}` },
    };
    const verification = await request(`/auth/${purpose}/verify`, init);
    expect(verification.status).toBe(400);
    expect(await verification.json()).toEqual({ error: "INVALID_REQUEST" });
    const expired = requireValue(verification.headers.get("Set-Cookie"));
    for (const attribute of ["__Host-veylo_challenge=;", "Max-Age=0", "Path=/", "Secure"])
      expect(expired).toContain(attribute);
    const replay = await request(`/auth/${purpose}/verify`, init);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "CHALLENGE_EXPIRED" });
  },
);
test("native WebSockets persist, replay, hibernate and reject revoked peers", async () => {
  const owner = await connect("owner-token");
  const peer = await connect("peer-token");
  const peerSender = await connect("peer-token");
  try {
    const item = encryptedItem({ id: pageId, vaultId: legacy.bundle.vaults[0].id });
    const mutation = { id: item.revisionId, baseVersion: 0, item };
    const ack = receive(owner, "ack");
    const event = receive(peer, "sync");
    owner.send(JSON.stringify(mutation));
    const saved = eventMessage(await ack);
    expect(saved).toMatchObject({ version: 1, item });
    expect(pageSocketMessageSchema.parse(JSON.parse(await event))).toEqual({
      type: "sync",
      pageId,
      cursor: saved.cursor,
    });
    await requireValue(runtime).unsafeEvictDurableObject("veylo-runtime-test", "PageRoom", {
      name: `personal:${legacy.bundle.id}`,
      webSockets: "hibernate",
    });
    const status = receive(owner, "status");
    owner.send("ping");
    const head = pageSocketMessageSchema.parse(JSON.parse(await status));
    expect(head).toMatchObject({ cursor: saved.cursor });
    const replay = receive(owner, "ack");
    owner.send(JSON.stringify(mutation));
    expect(eventMessage(await replay)).toEqual(saved);
    expect(await db.prepare("SELECT count(*) AS count FROM sync_events").first("count")).toBe(1);
    const updated = { ...item, revisionId: crypto.randomUUID() };
    const notification = receive(peer, "sync");
    const response = await request("/sync", {
      method: "POST",
      body: JSON.stringify({ id: updated.revisionId, baseVersion: 1, item: updated }),
    });
    expect(response.status).toBe(200);
    const eventSaved = eventSchema.parse(await response.json());
    expect(pageSocketMessageSchema.parse(JSON.parse(await notification))).toEqual({
      type: "sync",
      pageId,
      cursor: eventSaved.cursor,
    });
    const page = pullSchema.parse(await (await request(`/sync?cursor=${saved.cursor}`)).json());
    expect(page.events).toEqual([eventSaved]);
    await db.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?").bind(peerDevice).run();
    const next = { ...item, revisionId: crypto.randomUUID() };
    const pending = JSON.stringify({ id: next.revisionId, baseVersion: 2, item: next });
    const rejected = new Promise<number>((resolve) =>
      peerSender.addEventListener("close", ({ code }) => resolve(code), { once: true }),
    );
    peerSender.send(pending);
    expect(await rejected).toBe(1008);
    expect(await count()).toBe(2);
    const closed = new Promise<number>((resolve) =>
      peer.addEventListener("close", (candidateEvent) => resolve(candidateEvent.code), {
        once: true,
      }),
    );
    const finalAck = receive(owner, "ack");
    owner.send(pending);
    expect(eventMessage(await finalAck).version).toBe(3);
    expect(await closed).toBe(1008);
  } finally {
    owner.close(1000);
    peer.close(1000);
    peerSender.close(1000);
  }
}, 15000);
test("a D1 failure rolls back without ACK and the same mutation can retry after DO eviction", async () => {
  const before = await db
    .prepare("SELECT revision_id, version FROM items WHERE id = ?")
    .bind(pageId)
    .first<{ revision_id: string; version: number }>();
  const events = await count();
  const item = encryptedItem({ id: pageId, vaultId: legacy.bundle.vaults[0].id });
  const mutation = { id: item.revisionId, baseVersion: requireValue(before).version, item };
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
    await requireValue(runtime).unsafeEvictDurableObject("veylo-runtime-test", "PageRoom", {
      name: `personal:${legacy.bundle.id}`,
      webSockets: "close",
    });
    const reconnected = await connect("owner-token");
    try {
      const ack = receive(reconnected, "ack");
      reconnected.send(JSON.stringify(mutation));
      expect(eventMessage(await ack)).toMatchObject({
        version: requireValue(before).version + 1,
        item,
      });
      expect(await count()).toBe(Number(events) + 1);
    } finally {
      reconnected.close(1000);
    }
  } finally {
    await db.prepare("DROP TRIGGER IF EXISTS review_write_failure").run();
    socket.close();
  }
}, 15000);
test("retries an interrupted WS save through HTTP with exactly one durable revision", async () => {
  const item = encryptedItem({ vaultId: legacy.bundle.vaults[0].id });
  const body = JSON.stringify({ id: item.revisionId, baseVersion: 0, item });
  const socket = await connect("owner-token");
  socket.send(body);
  socket.close(1000);
  const response = await request("/sync", { method: "POST", body });
  expect(response.status).toBe(200);
  const saved = eventSchema.parse(await response.json());
  expect(saved).toMatchObject({ item, version: 1 });
  expect(
    await db
      .prepare("SELECT count(*) AS count FROM sync_events WHERE mutation_id = ?")
      .bind(item.revisionId)
      .first("count"),
  ).toBe(1);
});
test("an existing socket stops sending and receiving after logout", async () => {
  const token = "logout-session";
  const session = await tokenHash(token);
  await db
    .prepare(`INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at)
      SELECT ?, user_id, device_id, expires_at, reauth_at, created_at FROM sessions WHERE id = ?`)
    .bind(session, await tokenHash("owner-token"))
    .run();
  const sender = await connect(token);
  const receiver = await connect(token);
  try {
    const before = await count();
    const response = await request("/logout", {
      method: "POST",
      body: "{}",
      headers: { Cookie: `__Host-veylo_session=${token}` },
    });
    expect(response.status).toBe(200);
    const item = encryptedItem({ vaultId: legacy.bundle.vaults[0].id });
    const body = JSON.stringify({ id: item.revisionId, baseVersion: 0, item });
    const senderClosed = closedAccess(sender);
    sender.send(body);
    expect(await senderClosed).toBe("SESSION_EXPIRED");
    expect(await count()).toBe(before);
    const receiverClosed = closedAccess(receiver);
    expect((await request("/sync", { method: "POST", body })).status).toBe(200);
    expect(await receiverClosed).toBe("SESSION_EXPIRED");
  } finally {
    sender.close(1000);
    receiver.close(1000);
  }
}, 30000);

function closedAccess(socket: Awaited<ReturnType<typeof connect>>) {
  return new Promise<string>((resolve, reject) => {
    socket.addEventListener("message", () => reject(new Error("Unexpected data frame")));
    socket.addEventListener("close", ({ reason }) => resolve(reason), { once: true });
  });
}
