import { Hono } from "hono";
import * as v from "valibot";
import { encryptPush, validatePushKeys, vapidAuthorization } from "@veylo/crypto";
import { D1PushRepository } from "@veylo/db";
import { idSchema } from "@veylo/shared";
import { type AppEnv, type Ctx, currentSession, type Env } from "../context";

// Only browser-operated push services. Never resolve arbitrary user-provided hosts.
function allowedEndpoint(endpoint: string) {
  if (endpoint.length > 2048 || !URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    endpoint === url.href &&
    !endpoint.includes("#") &&
    url.pathname.length > 1 &&
    /^(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/.test(
      url.hostname,
    )
  );
}

function config(env: Env) {
  const {
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: privateKey,
    VAPID_SUBJECT: subject,
  } = env;
  if (publicKey && privateKey && subject) return { publicKey, privateKey, subject };
}

const mentionSchema = v.strictObject({ workspaceId: idSchema, pageId: idSchema, userId: idSchema });
type Mention = v.InferOutput<typeof mentionSchema>;

async function deliver(c: Ctx, keys: NonNullable<ReturnType<typeof config>>, mention?: Mention) {
  const session = currentSession(c);
  const db = new D1PushRepository(c.env.DB);
  const subscriptions = await db.recipients(
    mention?.userId ?? session.userId,
    mention && {
      senderId: session.userId,
      sessionId: session.id,
      workspaceId: mention.workspaceId,
      pageId: mention.pageId,
    },
  );
  const payload = new TextEncoder().encode(
    JSON.stringify(
      mention
        ? { type: "mention", url: `/${mention.workspaceId}/pages/${mention.pageId}` }
        : { type: "device-approval", url: "/?settings=devices" },
    ),
  );
  await Promise.allSettled(
    subscriptions.map(async (subscription) => {
      const { endpoint } = subscription;
      if (!allowedEndpoint(endpoint)) return;
      const body = await encryptPush(payload, subscription);
      const authorization = await vapidAuthorization(endpoint, keys);
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: authorization,
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: "300",
        },
        body,
      });
      if (response.status === 404 || response.status === 410) await db.expired(subscription);
      await response.body?.cancel();
    }),
  );
}

export function notifyPush(c: Ctx, mention?: Mention) {
  const keys = config(c.env);
  if (keys) c.executionCtx.waitUntil(deliver(c, keys, mention));
}

export const pushRoutes = new Hono<AppEnv>();
pushRoutes.get("/api/push", async (c) =>
  c.json({
    publicKey: config(c.env)?.publicKey ?? null,
    endpoint: await new D1PushRepository(c.env.DB).endpoint(currentSession(c)),
  }),
);
pushRoutes.put("/api/push", async (c) => {
  if (!config(c.env)) return c.json({ error: "PUSH_DISABLED" }, 503);
  const subscription = v.parse(
    v.strictObject({
      endpoint: v.pipe(v.string(), v.check(allowedEndpoint)),
      p256dh: v.pipe(v.string(), v.length(87)),
      auth: v.pipe(v.string(), v.length(22)),
    }),
    await c.req.json(),
  );
  try {
    await validatePushKeys(subscription);
  } catch {
    return c.json({ error: "INVALID_REQUEST" }, 400);
  }
  if (!(await new D1PushRepository(c.env.DB).subscribe(currentSession(c), subscription))) {
    return c.json({ error: "CONFLICT" }, 409);
  }
  return c.json({ ok: true });
});
pushRoutes.delete("/api/push", async (c) => {
  await new D1PushRepository(c.env.DB).unsubscribe(currentSession(c));
  return c.json({ ok: true });
});
pushRoutes.post("/api/push/mention", async (c) => {
  const mention = v.parse(mentionSchema, await c.req.json());
  if (mention.userId !== currentSession(c).userId) notifyPush(c, mention);
  return c.json({ ok: true });
});
