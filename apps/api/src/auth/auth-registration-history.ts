import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { tokenHash } from "@veylo/auth";
import { keyHistoryDigestMatches } from "@veylo/crypto";
import { idSchema } from "@veylo/shared";
import { keyHistoryPageSchema, type KeyHistorySegment } from "@veylo/shared/key-history";
import { checkedObject } from "@veylo/shared/validation";
import { type Ctx, accounts, cookieName } from "../context";

const registrationHistorySchema = checkedObject({
  bundleId: idSchema,
  segments: v.pipe(
    keyHistoryPageSchema,
    v.minLength(1),
    v.check((segments) => segments.every(({ kind }) => kind === "personal")),
  ),
});

export async function assertRegistrationHistoryDigests(segments: KeyHistorySegment[]) {
  const valid = await Promise.all(segments.map(keyHistoryDigestMatches));
  if (!valid.every(Boolean)) throw new HTTPException(400, { message: "INVALID_REQUEST" });
}

export async function registerHistory(c: Ctx) {
  const raw = getCookie(c, cookieName(c, "challenge"));
  if (!raw) throw new HTTPException(400, { message: "CHALLENGE_MISSING" });
  const { bundleId, segments } = v.parse(registrationHistorySchema, await c.req.json());
  await assertRegistrationHistoryDigests(segments);
  const staged = await accounts(c).stageRegistrationHistory(
    bundleId,
    await tokenHash(raw),
    segments,
  );
  if (!staged) throw new HTTPException(409, { message: "KEY_HISTORY_REGISTRATION_CONFLICT" });
  return c.json({ ok: true });
}
