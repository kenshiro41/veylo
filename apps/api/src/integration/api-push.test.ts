import * as v from "valibot";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { encryptPush } from "@veylo/crypto";
import { base64 } from "../context";
import { push } from "./api-mocks";
import { call, env, registerFixtureHooks, session, userId } from "./api.fixture";

vi.mock("@veylo/db", async () => (await import("./api-mocks")).repositories);
vi.mock("@veylo/crypto", { spy: true });
registerFixtureHooks();
afterEach(() => vi.unstubAllGlobals());

async function configure() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  env.VAPID_PUBLIC_KEY = base64(
    new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
  );
  env.VAPID_PRIVATE_KEY = (await crypto.subtle.exportKey("jwk", pair.privateKey)).d;
  env.VAPID_SUBJECT = "mailto:push@example.com";
  const receiver = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  return {
    endpoint: "https://fcm.googleapis.com/fcm/send/token",
    auth: base64(crypto.getRandomValues(new Uint8Array(16))),
    p256dh: base64(new Uint8Array(await crypto.subtle.exportKey("raw", receiver.publicKey))),
  };
}

const target = {
  userId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  pageId: crypto.randomUUID(),
};

it("binds subscriptions to the approved session and rejects untrusted destinations and keys", async () => {
  const subscription = await configure();
  push.subscribe.mockResolvedValue(true);
  push.endpoint.mockResolvedValue(subscription.endpoint);
  expect(await (await call("/push")).json()).toStrictEqual({
    publicKey: env.VAPID_PUBLIC_KEY,
    endpoint: subscription.endpoint,
  });
  for (const endpoint of [
    "http://fcm.googleapis.com/x",
    "https://localhost/x",
    "https://10.0.0.1/x",
    "https://[::1]/x",
    "https://x@fcm.googleapis.com/x",
    "https://fcm.googleapis.com.evil.test/x",
    "https://web.push.apple.com:8443/x",
  ]) {
    expect((await call("/push", { ...subscription, endpoint }, "PUT")).status).toBe(400);
  }
  expect((await call("/push", { ...subscription, p256dh: "A".repeat(87) }, "PUT")).status).toBe(
    400,
  );
  expect((await call("/push", subscription, "PUT")).status).toBe(200);
  expect(push.subscribe).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: session.id }),
    subscription,
  );
  expect((await call("/push", {}, "DELETE")).status).toBe(200);
  expect(push.unsubscribe).toHaveBeenCalledWith(
    expect.objectContaining({ deviceId: session.deviceId, userId }),
  );
});

it("skips unconfigured and self notifications and rejects extra plaintext", async () => {
  push.recipients.mockClear();
  expect((await call("/push/mention", target)).status).toBe(200);
  await configure();
  expect((await call("/push/mention", { ...target, userId })).status).toBe(200);
  expect((await call("/push/mention", { ...target, title: "private" })).status).toBe(400);
  expect(push.recipients).not.toHaveBeenCalled();
});

it("encrypts only a typed path and drops expired endpoints in background delivery", async () => {
  const subscription = await configure();
  const rows = [404, 410, 503].map((status) => ({
    ...subscription,
    endpoint: subscription.endpoint + status,
  }));
  push.recipients.mockResolvedValue([
    ...rows,
    { ...subscription, endpoint: "https://127.0.0.1/x" },
  ]);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(
      async (input) => new Response(null, { status: Number(v.parse(v.string(), input).slice(-3)) }),
    );
  vi.stubGlobal("fetch", fetch);
  expect((await call("/push/mention", target)).status).toBe(200);
  expect(push.recipients).toHaveBeenCalledWith(target.userId, {
    senderId: userId,
    sessionId: session.id,
    workspaceId: target.workspaceId,
    pageId: target.pageId,
  });
  expect(encryptPush).toHaveBeenCalledWith(
    new TextEncoder().encode(
      JSON.stringify({ type: "mention", url: `/${target.workspaceId}/pages/${target.pageId}` }),
    ),
    rows[0],
  );
  expect(fetch).toHaveBeenCalledTimes(3);
  const init = fetch.mock.calls.find(([url]) => url === subscription.endpoint + "404")?.[1];
  expect(init).toMatchObject({ method: "POST", redirect: "error" });
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  const headers = new Headers(init?.headers);
  expect(headers.get("Content-Encoding")).toBe("aes128gcm");
  expect(headers.get("TTL")).toBe("300");
  expect(headers.get("Authorization")).toMatch(/^vapid t=/);
  expect(push.expired).toHaveBeenCalledTimes(2);
  expect(push.expired).toHaveBeenCalledWith(rows[0]);
  expect(push.expired).toHaveBeenCalledWith(rows[1]);
});
