import { withSessionChange } from "@/application/account/passkeys.client";
import { verifyCurrentSession } from "@/application/account/session-changes.client";
import { reportFrontendException } from "@/application/observability/error-tracking.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { ApiError, isApiErrorCode } from "@veylo/api-client";
import { type Session } from "@veylo/shared";

function confirmReportedUnauthorized(
  runtime: VaultRuntime,
  actions: VaultActions,
  session: Session,
  notify: boolean,
) {
  const { accountGeneration, sessionGeneration } = runtime;
  const current = () =>
    runtime.accountGeneration === accountGeneration &&
    runtime.sessionGeneration === sessionGeneration &&
    useVault.getState().session === session;
  const notice = (error: string) => {
    if (notify) useVault.setState({ error });
  };

  // A rejected request can arrive before a concurrent rotation installs its new cookie.
  return withSessionChange(async () => {
    if (!current()) return;
    try {
      await verifyCurrentSession(session, session.approved);
      if (current()) notice("セッションが更新されました。操作を再試行してください");
    } catch (error) {
      if (!current()) return;
      if (isApiErrorCode(error, "DEVICE_REVOKED", 401)) {
        await actions.lockRevokedDevice(true);
        return;
      }
      if (error instanceof ApiError && error.status === 401) {
        actions.clearCloudSession();
        notice(actions.errorMessage(error));
        return;
      }
      notice("セッションを確認できませんでした。接続を確認して再試行してください");
      if (session.approved && useVault.getState().phase === "open") {
        actions.syncInBackground({ work: { verifySession: true } });
      }
    }
  });
}

export function reportVaultError(
  runtime: VaultRuntime,
  actions: VaultActions,
  error: unknown,
  notify: boolean,
) {
  reportFrontendException(error);
  const session = useVault.getState().session;
  if (isApiErrorCode(error, "DEVICE_REVOKED", 401)) {
    if (session) actions.lockRevokedDevice(true).catch(reportFrontendException);
    return;
  }
  if (error instanceof ApiError && error.status === 401 && session) {
    confirmReportedUnauthorized(runtime, actions, session, notify).catch(reportFrontendException);
    return;
  }
  if (notify) useVault.setState({ error: actions.errorMessage(error) });
}
