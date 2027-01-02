import { api, ApiError } from "@veylo/api-client";
import { type Session } from "@veylo/shared";

export const SESSION_LOCK = "veylo-session";
export const SESSION_ROTATED = "veylo-session-rotated";

export async function withSessionProbe<T>(source: "sync" | "socket", probe: () => Promise<T>) {
  const browser: Partial<Pick<Navigator, "locks">> = navigator;
  if (!browser.locks) return probe();
  // Logout holds the exclusive lock while draining sync. Leave verification queued on contention.
  return browser.locks.request(
    SESSION_LOCK,
    { mode: "shared", ifAvailable: source === "sync" },
    (lock) => {
      if (!lock) {
        throw new TypeError(
          "アカウントまたはセッションの切り替え中です。しばらく待ってから再試行してください",
        );
      }
      return probe();
    },
  );
}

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

export async function verifyCurrentSession(session: Session | null, requireApproved: boolean) {
  const current = await api.v1.me().catch((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) throw cause;
    throw new TypeError("セッションを確認できませんでした。通信状況を確認して再試行してください", {
      cause,
    });
  });
  if (!session || (requireApproved && !current.approved) || deviceScopeChanged(session, current)) {
    throw new ApiError(401, { error: "SESSION_CHANGED" });
  }
}
