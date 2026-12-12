import { type Session } from "@veylo/shared";

export const SESSION_ROTATED = "veylo-session-rotated";

function sessionEnvelopeKey(session: Session) {
  const envelope = session.encryptedDisplayName;
  return envelope ? `${envelope.iv}:${envelope.data}` : "";
}

export function deviceScopeChanged(previous: Session | null, next: Session) {
  return (
    previous !== null && (previous.userId !== next.userId || previous.deviceId !== next.deviceId)
  );
}

export function sessionChanged(previous: Session | null, next: Session) {
  if (!previous) return true;
  const fields: (keyof Session)[] = [
    "userId",
    "deviceId",
    "approved",
    "deviceKeyEnrolled",
    "hasGrant",
    "hasRecoveryKey",
    "keyFingerprint",
    "rpId",
  ];
  return (
    fields.some((field) => previous[field] !== next[field]) ||
    sessionEnvelopeKey(previous) !== sessionEnvelopeKey(next)
  );
}
