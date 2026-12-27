import { eq } from "drizzle-orm";
import { type DrizzleD1Database } from "drizzle-orm/d1";
import { type DeviceKeyGrant, type Envelope, type KeyBundle } from "@veylo/shared";
import { KEY_HISTORY_PAGE_SIZE } from "@veylo/shared/key-history";
import { registrationKeyArchive } from "./account-registration-history";
import { type Credential } from "./passkey-accounts";
import {
  users,
  devices,
  sessions,
  passkeys,
  vaultKeys,
  vaults,
  deviceKeyGrants,
  keyHistorySegments,
  registrationKeyHistory,
} from "./schema";

export type RegisterInput = {
  bundle: KeyBundle;
  deviceId: string;
  deviceHash: string;
  name: string;
  signPublicKey?: string;
  encryptPublicKey?: string;
  keyFingerprint?: string;
  recoveryPublicKey?: string;
  minDeviceSuite?: 1 | 2;
  accessKeyVersion?: number;
  deviceGrant?: DeviceKeyGrant;
  sessionHash: string;
  previousSessionHash?: string;
  expiresAt: number;
  credential: Credential;
  encryptedDisplayName?: Envelope;
  registrationChallengeId?: string;
};
function registerUserRow(input: RegisterInput, now: number) {
  return {
    id: input.bundle.id,
    bundle: input.bundle,
    createdAt: now,
    minDeviceSuite: input.minDeviceSuite ?? 1,
    recoveryPublicKey: input.recoveryPublicKey ?? null,
    accessKeyVersion: input.accessKeyVersion ?? 1,
    encryptedDisplayName: input.encryptedDisplayName ?? null,
  };
}
function registerDeviceRow(input: RegisterInput, now: number) {
  return {
    id: input.deviceId,
    userId: input.bundle.id,
    tokenHash: input.deviceHash,
    name: input.name,
    status: "approved" as const,
    createdAt: now,
    lastSeenAt: now,
    signPublicKey: input.signPublicKey ?? null,
    encryptPublicKey: input.encryptPublicKey ?? null,
    keyFingerprint: input.keyFingerprint ?? null,
    approvedAt: now,
    approvedByDeviceId: input.deviceId,
  };
}
function registerPasskeyRow(input: RegisterInput, now: number) {
  return {
    ...input.credential,
    name: input.credential.name ?? "",
    deviceType: input.credential.deviceType ?? null,
    backedUp: input.credential.backedUp ?? false,
    lastUsedAt: now,
    userId: input.bundle.id,
    createdAt: now,
  };
}

export async function registerAccount(db: DrizzleD1Database, input: RegisterInput) {
  const { bundle, credential } = input;
  const archive = await registrationKeyArchive(db, bundle, input.registrationChallengeId);
  if (!archive) return false;
  const now = Date.now();
  const keys = bundle.vaults.flatMap((v) =>
    [...v.previous, v].map((k) => ({
      id: `${v.id}:${k.keyVersion}`,
      vaultId: v.id,
      keyVersion: k.keyVersion,
      master: k.master,
      recovery: k.recovery,
      updatedAt: now,
    })),
  ); // D1 allows at most 100 bound parameters per statement; keep the batch atomic.
  const keyInserts = [];
  for (let offset = 0; offset < keys.length; offset += 10) {
    keyInserts.push(db.insert(vaultKeys).values(keys.slice(offset, offset + 10)));
  }
  const archived = archive.map((segment) => ({
    vaultId: segment.vaultId,
    keyVersion: segment.head.keyVersion,
    segment,
  }));
  const archiveInserts = [];
  for (let offset = 0; offset < archived.length; offset += KEY_HISTORY_PAGE_SIZE) {
    archiveInserts.push(
      db.insert(keyHistorySegments).values(archived.slice(offset, offset + KEY_HISTORY_PAGE_SIZE)),
    );
  }
  await db.batch([
    db.insert(users).values(registerUserRow(input, now)),
    db.insert(devices).values(registerDeviceRow(input, now)),
    db.insert(passkeys).values(registerPasskeyRow(input, now)),
    db.insert(sessions).values({
      id: input.sessionHash,
      managementId: crypto.randomUUID(),
      userId: bundle.id,
      deviceId: input.deviceId,
      expiresAt: input.expiresAt,
      reauthAt: now,
      createdAt: now,
      credentialId: credential.id,
    }),
    db.insert(vaults).values(
      bundle.vaults.map((v) => ({
        id: v.id,
        userId: bundle.id,
        kind: v.kind,
        keyVersion: v.keyVersion,
        updatedAt: now,
      })),
    ),
    ...keyInserts,
    ...archiveInserts,
    ...(input.deviceGrant
      ? [db.insert(deviceKeyGrants).values({ ...input.deviceGrant, userId: bundle.id })]
      : []),
    ...(input.previousSessionHash
      ? [db.delete(sessions).where(eq(sessions.id, input.previousSessionHash))]
      : []),
    ...(input.registrationChallengeId
      ? [
          db
            .delete(registrationKeyHistory)
            .where(eq(registrationKeyHistory.challengeId, input.registrationChallengeId)),
        ]
      : []),
  ]);
  return true;
}
