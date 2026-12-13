import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { keyHistoryDigestMatches } from "@veylo/crypto";
import { type D1AccountRepository } from "@veylo/db";
import { keyBundleSchema } from "@veylo/shared";
import { type KeysUpdateBody } from "@veylo/shared/requests";
import { validKeyBundleTransition, validateKeyUpdateOptions } from "./key-update-validation";
import { verifyRecoveryChange } from "./recovery-change";

export async function updateAccountKeys(
  db: D1AccountRepository,
  { userId, deviceId }: { userId: string; deviceId: string },
  input: KeysUpdateBody,
) {
  const current = await db.account(userId);
  if (!current || current.bundleVersion !== input.baseVersion) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
  const previous = v.parse(keyBundleSchema, current.bundle);
  if (!validKeyBundleTransition(userId, previous, input.bundle)) {
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  }
  for (const vault of input.bundle.vaults) {
    if (vault.history && !(await keyHistoryDigestMatches(vault.history))) {
      throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
    }
  }
  const recoveryChange = await verifyRecoveryChange(db, { userId, deviceId }, current, input);
  await validateKeyUpdateOptions(db, {
    userId,
    deviceId,
    current,
    input,
    migrationKeys: recoveryChange?.migration?.keys,
  });
  const result = await db.updateKeys(userId, input.bundle, input.baseVersion, {
    nextAccessKeyVersion: input.nextAccessKeyVersion,
    grants: input.grants,
    recoveryChange,
  });
  if (!result) throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return { version: input.baseVersion + 1 };
}
