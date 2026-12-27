import { type MigrationPeer, PQ_REVIEW, PQ_SUITE } from "@veylo/shared";
import { type DeviceKeyPair, signTranscript, verifyDeviceSignature } from "./device-keys";
import { ECDSA_SIGN, verifyClassical } from "./legacy-auth";
import { encode, encoder } from "./primitives";

type Context = {
  userId: string;
  baseVersion: number;
  coordinatorId: string;
  coordinatorFingerprint: string;
};
const lifetime = 30 * 60 * 1000;

function transcript(context: Context, peer: Omit<MigrationPeer, "signature" | "legacySignature">) {
  return JSON.stringify([
    "veylo",
    PQ_SUITE,
    "migrate-peer",
    context.userId,
    context.baseVersion,
    context.coordinatorId,
    context.coordinatorFingerprint,
    peer.deviceId,
    peer.previousSignPublicKey,
    peer.previousEncryptPublicKey,
    peer.signPublicKey,
    peer.encryptPublicKey,
    peer.expiresAt,
  ]);
}

export async function signMigrationPeer(
  context: Context,
  previous: DeviceKeyPair,
  next: DeviceKeyPair,
) {
  if (!PQ_REVIEW || previous.deviceId !== next.deviceId) throw new Error("端末鍵が一致しません");
  const peer = {
    deviceId: next.deviceId,
    previousSignPublicKey: previous.signPublicKey,
    previousEncryptPublicKey: previous.encryptPublicKey,
    signPublicKey: next.signPublicKey,
    encryptPublicKey: next.encryptPublicKey,
    expiresAt: Date.now() + lifetime,
  };
  const message = transcript(context, peer);
  return {
    ...peer,
    legacySignature: encode(
      new Uint8Array(
        await crypto.subtle.sign(ECDSA_SIGN, previous.signPrivateKey, encoder.encode(message)),
      ),
    ),
    signature: await signTranscript(next.signPrivateKey, message),
  };
}

export async function verifyMigrationPeer(context: Context, peer: MigrationPeer) {
  const now = Date.now();
  if (!PQ_REVIEW || peer.expiresAt <= now || peer.expiresAt > now + lifetime) return false;
  const message = transcript(context, peer);
  try {
    return (
      (await verifyClassical(peer.previousSignPublicKey, peer.legacySignature, message, false)) &&
      (await verifyDeviceSignature(peer.signPublicKey, peer.signature, message))
    );
  } catch {
    return false;
  }
}
