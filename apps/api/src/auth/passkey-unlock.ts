import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { type D1AccountRepository } from "@veylo/db";
import { type KeyBundle, keyBundleSchema, preservesPasskeyAccess } from "@veylo/shared";
import { type verifiedCredential } from "./passkey-credential";

function appendsSingleCredential(
  previous: NonNullable<KeyBundle["passkeyAccess"]>,
  next: NonNullable<KeyBundle["passkeyAccess"]>,
  credentialId: string,
) {
  return (
    (next.keyVersion ?? 1) === (previous.keyVersion ?? 1) &&
    !previous.credentials.some(({ id }) => id === credentialId) &&
    next.credentials.length === previous.credentials.length + 1 &&
    next.credentials.some(({ id }) => id === credentialId)
  );
}

function addsCredential(previous: KeyBundle, next: KeyBundle, credentialId: string) {
  const access = previous.passkeyAccess;
  const nextAccess = next.passkeyAccess;
  if (!access || !nextAccess) return false;
  return (
    next.id === previous.id &&
    JSON.stringify(previous.vaults) === JSON.stringify(next.vaults) &&
    appendsSingleCredential(access, nextAccess, credentialId) &&
    preservesPasskeyAccess(previous, next)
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
  if (!current || current.bundleVersion !== baseVersion) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
  const currentVersion = current.accessKeyVersion;
  const nextVersion = bundle.passkeyAccess?.keyVersion ?? 1;
  if (
    nextVersion !== currentVersion ||
    !addsCredential(v.parse(keyBundleSchema, current.bundle), bundle, credential.id)
  ) {
    throw new HTTPException(400, { message: "PASSKEY_WRAP_MISMATCH" });
  }
  if (
    !(await db.addUnlockPasskey(
      userId,
      { ...credential, name: passkeyName ?? "" },
      bundle,
      baseVersion,
    ))
  ) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
  return { version: baseVersion + 1 };
}
