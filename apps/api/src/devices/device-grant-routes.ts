import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { randomToken } from "@veylo/auth";
import { claimGrantSchema, selfGrantSchema } from "@veylo/shared/requests";
import { type Ctx, accounts, currentSession, recent } from "../context";
import { readDeviceGrant, saveSelfGrant } from "./device-grant";
import { consumeChallenge, issueChallenge } from "./device-proof";

export async function grantOptions(c: Ctx) {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const challenge = randomToken();
  await issueChallenge(c, "device-grant", challenge, { userId, sessionId, deviceId });
  return c.json({ challenge, deviceId });
}

export async function claimGrant(c: Ctx) {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const ch = await consumeChallenge(c, "device-grant");
  if (ch.userId !== userId || ch.sessionId !== sessionId || ch.deviceId !== deviceId) {
    throw new HTTPException(400);
  }
  const { deviceProof } = v.parse(claimGrantSchema, await c.req.json());
  const db = accounts(c, true);
  return c.json(await readDeviceGrant(db, { userId, deviceId }, deviceProof, ch.challenge));
}

export async function selfGrant(c: Ctx) {
  recent(c);
  const { grant } = v.parse(selfGrantSchema, await c.req.json());
  const { userId, deviceId } = currentSession(c);
  const db = accounts(c, true);
  await saveSelfGrant(db, { userId, deviceId }, grant);
  return c.json({ ok: true });
}
