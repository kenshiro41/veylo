import { type ScheduledController } from "@cloudflare/workers-types";
import { type Next, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import * as v from "valibot";
import { tokenHash } from "@veylo/auth";
import { D1AccountRepository } from "@veylo/db";
import { idSchema } from "@veylo/shared";
import { MAX_API_BODY_BYTES } from "@veylo/shared/requests";
import { accountRoutes } from "./account/account-routes";
import { status, processErasures } from "./account/erasure";
import { authRoutes } from "./auth/auth-routes";
import { readDeviceTokens } from "./auth/device-cookie";
import { authenticateRequest } from "./auth/session-middleware";
import { verifyTurnstile } from "./auth/turnstile";
import {
  currentSession,
  type Env,
  type AppEnv,
  type Ctx,
  accounts,
  cookieName,
  cookie,
} from "./context";
import { deviceRoutes } from "./devices/device-routes";
import { handleError } from "./http/error-handler";
import { requestMiddleware } from "./http/request-middleware";
import { pushRoutes } from "./push/push";
import { getPublicShare, shareRoutes } from "./shares/share-routes";
import { syncRoutes } from "./sync/sync-routes";
import { drainTrashAttachments } from "./sync/trash-gc";
import { workspacesRoutes } from "./workspaces/workspaces-routes";
export type { Env } from "./context";
export { CryptoRollout } from "./account/crypto-rollout";
export { PageRoom } from "./sync/page-room";

export const app = new Hono<AppEnv>();
app.use("*", secureHeaders());
app.use("*", (c: Ctx, next: Next) =>
  bodyLimit({ maxSize: c.req.path.startsWith("/api/files/") ? 7_100_000 : MAX_API_BODY_BYTES })(
    c,
    next,
  ),
);
app.use("*", requestMiddleware);
app.onError(handleError);
app.get("/api/health", (c) => c.json({ ok: true }));

app.post("/api/turnstile/verify", verifyTurnstile);
app.get("/api/shares/:id", getPublicShare);

app.post("/api/logout", async (c) => {
  const raw = getCookie(c, cookieName(c, "session"));
  const device = readDeviceTokens(c)[0];
  if (raw || device) {
    await accounts(c).removeSession(
      raw ? await tokenHash(raw) : "",
      device ? await tokenHash(device) : undefined,
      raw?.split(".")[1],
    );
  }
  for (const name of ["session", "human", "challenge"]) cookie(c, name, "", 0);
  return c.json({ ok: true });
});

app.post("/api/account/erasure/status", async (c) => c.json(await status(c, await c.req.json())));
app.use("/api/*", authenticateRequest);

app.get("/api/turnstile/status", (c) => c.json({ ok: true }));
app.post("/api/session/activity", async (c) => {
  const session = currentSession(c);
  const { userId, deviceId } = v.parse(
    v.object({ userId: idSchema, deviceId: idSchema }),
    await c.req.json(),
  );
  if (session.userId !== userId || session.deviceId !== deviceId) {
    return c.json({ error: "SESSION_CHANGED" }, 409);
  }
  await accounts(c).recordActivity(userId);
  return c.json({ ok: true });
});
app.get("/api/me", async (c) => {
  const session = currentSession(c);
  const device = c.get("device");
  const approved = c.get("approved");
  const db = accounts(c);
  const [account, hasGrant] = await Promise.all([
    db.account(session.userId),
    approved ? db.hasDeviceGrant(session.userId, session.deviceId) : Promise.resolve(false),
  ]);
  return c.json({
    userId: session.userId,
    deviceId: session.deviceId,
    deviceName: device?.name ?? null,
    approved,
    deviceKeyEnrolled: Boolean(device?.signPublicKey),
    hasGrant,
    hasRecoveryKey: Boolean(account?.recoveryPublicKey),
    keyFingerprint: device?.keyFingerprint ?? null,
    encryptedDisplayName: account?.encryptedDisplayName ?? null,
    ...(account?.encryptedAvatar ? { encryptedAvatar: account.encryptedAvatar } : {}),
    rpId: c.env.RP_ID,
  });
});
export async function scheduled(_controller: ScheduledController, env: Env) {
  await new D1AccountRepository(env.DB).removeExpiredAuthData();
  await processErasures(env);
  await drainTrashAttachments(env);
}
app.route("/", authRoutes);
app.route("/", workspacesRoutes);
app.route("/", accountRoutes);
app.route("/", deviceRoutes);
app.route("/", pushRoutes);
app.route("/", syncRoutes);
app.route("/", shareRoutes);
export default { fetch: app.fetch };
