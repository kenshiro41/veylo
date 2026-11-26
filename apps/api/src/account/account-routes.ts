import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod"; // The internal Durable Object fetch uses the Worker's Request constructor.
import {
  type DeviceKeyGrant,
  deviceKeyGrantSchema,
  type KeyBundle,
  keyBundleSchema,
  preservesPasskeyAccess,
  preservesRecoveryKeys,
  recoveryPublicKeySchema,
  requireValue,
} from "@veylo/shared";
import { currentSession, type AppEnv, type Ctx, accounts, cookie, recent } from "../context";
import { assertSignedGrant } from "../devices/device-proof";

export const accountRoutes = new Hono<AppEnv>();

const keysUpdateSchema = z.object({
  bundle: keyBundleSchema,
  baseVersion: z.number().int().positive(),
  recoveryPublicKey: recoveryPublicKeySchema.optional(),
  nextAccessKeyVersion: z.number().int().positive().optional(),
  grants: z.array(deviceKeyGrantSchema).max(64).optional(),
});

async function requireApproverPublicKey(c: Ctx, userId: string, deviceId: string) {
  const approver = await accounts(c, true).deviceById(userId, deviceId);
  if (!approver || approver.status !== "approved" || !approver.signPublicKey)
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  return approver.signPublicKey;
}

async function verifyRotationGrants(
  c: Ctx,
  params: {
    userId: string;
    grants: DeviceKeyGrant[];
    expectedVersion: number;
    requireAllApproved: boolean;
  },
) {
  const { userId, grants, expectedVersion, requireAllApproved } = params;
  const approverId = currentSession(c).deviceId;
  const approverPublicKey = await requireApproverPublicKey(c, userId, approverId);
  const approvedDevices = await accounts(c, true).approvedDevicesWithKeys(userId);
  const byId = new Map(approvedDevices.map((d) => [d.id, d]));
  const seen = new Set<string>();
  for (const grant of grants) {
    if (seen.has(grant.targetDeviceId))
      throw new HTTPException(400, { message: "INVALID_REQUEST" });
    seen.add(grant.targetDeviceId);
    const target = byId.get(grant.targetDeviceId);
    if (!target?.signPublicKey || !target.encryptPublicKey)
      throw new HTTPException(409, { message: "KEY_CONFLICT" });
    await assertSignedGrant({
      grant,
      userId,
      targetDeviceId: target.id,
      targetSignPublicKey: target.signPublicKey,
      targetEncryptPublicKey: target.encryptPublicKey,
      approverPublicKey,
      expectedApproverDeviceId: approverId,
      expectedKind: "device",
      expectedAccessKeyVersion: expectedVersion,
    });
  }
  const missing =
    requireAllApproved &&
    approvedDevices.some((d) => d.signPublicKey && d.encryptPublicKey && !seen.has(d.id));
  if (missing) throw new HTTPException(409, { message: "KEY_CONFLICT" });
}

function validKeyBundleTransition(userId: string, previous: KeyBundle, next: KeyBundle) {
  return (
    next.id === userId &&
    preservesPasskeyAccess(previous, next) &&
    preservesRecoveryKeys(previous, next) &&
    previous.vaults.every((v) =>
      next.vaults.some((n) => n.id === v.id && n.keyVersion <= v.keyVersion + 1),
    )
  );
}

function assertRecoveryKeyUnchanged(
  currentKey: string | null | undefined,
  requestedKey: string | undefined,
) {
  if (requestedKey !== undefined && currentKey && currentKey !== requestedKey)
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
}

function validateNextAccessKeyUpdate(input: z.infer<typeof keysUpdateSchema>, currentAkv: number) {
  const access = input.bundle.passkeyAccess;
  const bundleAkv = access?.keyVersion ?? 1;
  if (
    !access ||
    input.nextAccessKeyVersion !== currentAkv + 1 ||
    bundleAkv !== input.nextAccessKeyVersion ||
    !input.grants
  )
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  return input.nextAccessKeyVersion;
}

function validateSameAccessKeyUpdate(input: z.infer<typeof keysUpdateSchema>, currentAkv: number) {
  const access = input.bundle.passkeyAccess;
  if (access && (access.keyVersion ?? 1) !== currentAkv)
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  if (input.grants && !access) throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  return currentAkv;
}

async function validateKeyUpdateOptions(
  c: Ctx,
  params: {
    userId: string;
    current: { recoveryPublicKey?: string | null; accessKeyVersion?: number | null };
    input: z.infer<typeof keysUpdateSchema>;
  },
) {
  const { userId, current, input } = params;
  const currentAkv = current.accessKeyVersion ?? 1;
  assertRecoveryKeyUnchanged(current.recoveryPublicKey, input.recoveryPublicKey);
  if (input.nextAccessKeyVersion !== undefined) {
    const expectedVersion = validateNextAccessKeyUpdate(input, currentAkv);
    await verifyRotationGrants(c, {
      userId,
      grants: requireValue(input.grants),
      expectedVersion,
      requireAllApproved: true,
    });
    return;
  }
  const expectedVersion = validateSameAccessKeyUpdate(input, currentAkv);
  if (input.grants)
    await verifyRotationGrants(c, {
      userId,
      grants: input.grants,
      expectedVersion,
      requireAllApproved: false,
    });
}

accountRoutes.get("/api/keys", async (c) => {
  const row = await accounts(c).account(currentSession(c).userId);
  return c.json({ bundle: requireValue(row).bundle, version: requireValue(row).bundleVersion });
});

accountRoutes.post("/api/keys", async (c) => {
  recent(c);
  const input = keysUpdateSchema.parse(await c.req.json());
  const db = accounts(c, true);
  const userId = currentSession(c).userId;
  const current = await db.account(userId);
  if (!current || current.bundleVersion !== input.baseVersion)
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  const previous = keyBundleSchema.parse(current.bundle);
  if (!validKeyBundleTransition(userId, previous, input.bundle))
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  await validateKeyUpdateOptions(c, { userId, current, input });
  const result = await db.updateKeys(userId, input.bundle, input.baseVersion, {
    recoveryPublicKey: current.recoveryPublicKey ? undefined : input.recoveryPublicKey,
    nextAccessKeyVersion: input.nextAccessKeyVersion,
    grants: input.grants,
  });
  if (!result) throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ version: result.bundleVersion });
});

accountRoutes.get("/api/sessions", async (c) =>
  c.json(await accounts(c).listSessions(currentSession(c).userId)),
);

accountRoutes.post("/api/sessions/revoke", async (c) => {
  recent(c);
  await accounts(c, true).removeSessions(currentSession(c).userId);
  for (const name of ["session", "human", "challenge"]) cookie(c, name, "", 0);
  return c.json({ ok: true });
});
