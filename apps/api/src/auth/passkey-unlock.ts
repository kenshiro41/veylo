import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { type D1AccountRepository } from "@veylo/db";
import { type KeyBundle, keyBundleSchema, preservesPasskeyAccess } from "@veylo/shared";
import { type verifiedCredential } from "./passkey-credential";

function addsCredential(previous: KeyBundle, next: KeyBundle, credentialId: string) {
  const access = previous.passkeyAccess;
  const entries = next.passkeyAccess?.credentials;
  return (
    access &&
    entries &&
    next.id === previous.id &&
    JSON.stringify(previous.vaults) === JSON.stringify(next.vaults) &&
    preservesPasskeyAccess(previous, next) &&
    entries.length === access.credentials.length + 1 &&
    entries.some(({ id }) => id === credentialId)
  );
}

export async function addUnlockPasskey(
  db: D1AccountRepository,
  userId: string,
  credential: Awaited<ReturnType<typeof verifiedCredential>>,
  {
    bundle,
    baseVersion,
    passkeyName,
  }: { bundle: KeyBundle; baseVersion: number; passkeyName?: string },
) {
  const current = await db.account(userId);
  if (!current || current.bundleVersion !== baseVersion)
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  if (!addsCredential(v.parse(keyBundleSchema, current.bundle), bundle, credential.id))
    throw new HTTPException(400, { message: "PASSKEY_WRAP_MISMATCH" });
  if (
    !(await db.addUnlockPasskey(
      userId,
      { ...credential, name: passkeyName ?? "" },
      bundle,
      baseVersion,
    ))
  )
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return { version: baseVersion + 1 };
}
