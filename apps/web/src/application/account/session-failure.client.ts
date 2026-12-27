import { withSessionChange } from "@/application/account/passkeys.client";
import { verifyCurrentSession } from "@/application/account/session-changes.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import { reportFrontendException } from "@/application/observability/error-tracking.client";
import { type VaultSync } from "@/application/sync/vault-sync.client";
import { errorMessage } from "@/application/vault-error.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { ApiError, isApiErrorCode } from "@veylo/api-client";
import { type Session } from "@veylo/shared";

type Dependencies = {
  session: Pick<VaultAccountSession, "clearCloudSession" | "lockRevokedDevice">;
  sync: Pick<VaultSync, "syncInBackground">;
};

function confirmReportedUnauthorized(
  runtime: VaultRuntime,
  actions: Dependencies,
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
        await actions.session.lockRevokedDevice(true);
        return;
      }
      if (error instanceof ApiError && error.status === 401) {
        actions.session.clearCloudSession();
        notice(errorMessage(error));
        return;
      }
      notice("セッションを確認できませんでした。接続を確認して再試行してください");
      if (session.approved && useVault.getState().phase === "open") {
        actions.sync.syncInBackground({ work: { verifySession: true } });
      }
    }
  });
}

function reportVaultError(
  runtime: VaultRuntime,
  actions: Dependencies,
  error: unknown,
  notify: boolean,
) {
  reportFrontendException(error);
  const session = useVault.getState().session;
  if (isApiErrorCode(error, "DEVICE_REVOKED", 401)) {
    if (session) actions.session.lockRevokedDevice(true).catch(reportFrontendException);
    return;
  }
  if (error instanceof ApiError && error.status === 401 && session) {
    confirmReportedUnauthorized(runtime, actions, session, notify).catch(reportFrontendException);
    return;
  }
  if (notify) useVault.setState({ error: errorMessage(error) });
}

export class VaultErrors {
  constructor(
    private runtime: VaultRuntime,
    private actions: Dependencies,
  ) {}
  report = (error: unknown, options?: { notify?: boolean }) =>
    reportVaultError(this.runtime, this.actions, error, options?.notify !== false);
}
