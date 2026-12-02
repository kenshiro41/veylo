import { reconcileSessionDisplayName } from "@/application/account/account-display-name.client";
import {
  reauthenticate,
  withSessionChange,
  type PasskeyKey,
} from "@/application/account/passkeys.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { VaultAccountLogout } from "@/application/account/vault-account-logout.client";
import { incomingApproval } from "@/application/devices/approval-secret.client";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  type ApprovalRequest,
  loadApprovalRequest,
  prepareApprovalRequest,
  rememberRevokedDevices,
} from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { DEVICE_REVOKED_NOTICE, isDeviceRevokedError } from "@/application/vault-core.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { ApiError, api } from "@veylo/api-client";
import { type DeviceKeyPair } from "@veylo/crypto";
import { type Session } from "@veylo/shared";
import { type LocalStore, readAccountRegistry, registerAccount } from "@veylo/storage";

const set = useVault.setState;

type SessionRefreshResult =
  | { status: "approved"; session: Session }
  | { status: "pending"; session: Session }
  | { status: "expired" }
  | { status: "stale" };

export class VaultAccountSession {
  logout: VaultAccountLogout["logout"];
  handleRemoteLogoutStart: VaultAccountLogout["handleRemoteLogoutStart"];
  handleRemoteLogout: VaultAccountLogout["handleRemoteLogout"];
  deleteLocalData: VaultAccountLogout["deleteLocalData"];
  handleRemoteDeleteLocal: VaultAccountLogout["handleRemoteDeleteLocal"];

  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private related: () => { keys: VaultAccountKeys },
  ) {
    const logoutActions = new VaultAccountLogout(runtime, actions, this.clearPendingPasskey);
    this.logout = logoutActions.logout;
    this.handleRemoteLogoutStart = logoutActions.handleRemoteLogoutStart;
    this.handleRemoteLogout = logoutActions.handleRemoteLogout;
    this.deleteLocalData = logoutActions.deleteLocalData;
    this.handleRemoteDeleteLocal = logoutActions.handleRemoteDeleteLocal;
  }

  applyConnectedSession(
    session: Session,
    deviceFingerprint: string | undefined,
    approvalRequest: ApprovalRequest | undefined,
  ) {
    const previous = useVault.getState().session;
    this.runtime.sessionGeneration++;
    this.runtime.clearOobApproval();
    this.runtime.approvalCheck = undefined;
    if (deviceScopeChanged(previous, session)) {
      incomingApproval.clear();
      this.actions().resetSyncQueue();
    }
    set({
      session,
      accountId: session.userId,
      accountKind: "cloud",
      deviceRevoked: false,
      pendingLogout: false,
      ...(deviceFingerprint ? { deviceFingerprint } : {}),
      approvalRequest,
      approvalNotice: undefined,
      error: "",
    });
  }

  rememberPendingUnlock(session: Session, epoch: number, credential?: PasskeyKey) {
    this.runtime.pendingPasskey = {
      credential,
      session,
      epoch,
      deadline: performance.now() + 300_000,
      timer: setTimeout(this.clearPendingPasskey, 300_000),
    };
  }

  clearPendingPasskey = () => {
    clearTimeout(this.runtime.pendingPasskey?.timer);
    this.runtime.pendingPasskey = undefined;
  };

  pendingUnlockProof(session: Session, epoch: number) {
    const proof = this.runtime.pendingPasskey;
    if (
      proof?.epoch === epoch &&
      performance.now() < proof.deadline &&
      proof.session.deviceId === session.deviceId &&
      proof.session.userId === session.userId
    )
      return proof;
  }

  async acceptSession(store: LocalStore, session: Session) {
    if (store.accountId && store.accountId !== session.userId) return false;
    return store.transaction("rw", store.meta, async () => {
      const bundle = await store.bundle();
      const bound = (await store.meta.get("userId"))?.value;
      if ((bound && bound !== session.userId) || (bundle && bundle.id !== session.userId))
        return false;
      if (!bound) await store.meta.put({ key: "userId", value: session.userId });
      return true;
    });
  }

  private syncSessionState(
    session: Session,
    fp: string | undefined,
    approvalRequest?: ApprovalRequest,
  ) {
    const {
      session: previous,
      deviceFingerprint,
      approvalRequest: previousRequest,
    } = useVault.getState();
    if (deviceScopeChanged(previous, session)) {
      this.runtime.clearOobApproval();
      incomingApproval.clear();
      this.clearPendingPasskey();
      this.actions().resetSyncQueue();
    }
    const requestChanged = previousRequest?.nonce !== approvalRequest?.nonce;
    if (requestChanged) this.runtime.clearOobApproval();
    const updatedSession = sessionChanged(previous, session);
    if (!updatedSession && fp === deviceFingerprint && !requestChanged) return;
    set({
      session: updatedSession ? session : previous,
      accountId: session.userId,
      approvalRequest,
      deviceFingerprint: fp,
    });
  }

  private isStaleSessionRefresh(
    sessionEpoch: number,
    accountEpoch: number,
    expectedSession: Session | null,
  ) {
    return (
      sessionEpoch !== this.runtime.sessionGeneration ||
      accountEpoch !== this.runtime.accountGeneration ||
      useVault.getState().session !== expectedSession
    );
  }

  async sessionApproval(store: LocalStore, session: Session, priorIdentity?: DeviceKeyPair) {
    const identity = await loadDeviceIdentity(store);
    const changed = priorIdentity && identity && priorIdentity.fingerprint !== identity.fingerprint;
    const request =
      identity?.deviceId === session.deviceId
        ? await prepareApprovalRequest(
            store,
            session,
            identity,
            changed ? "changed-identity" : undefined,
          )
        : await loadApprovalRequest(store, session);
    return { fingerprint: identity?.fingerprint ?? session.keyFingerprint ?? undefined, request };
  }

  private async openBoundStoreForSession(session: Session) {
    const store = await this.runtime.openStore(session.userId);
    registerAccount(session.userId, "cloud", true);
    const [bundle, pendingKeys] = await Promise.all([
      store.bundle(),
      this.related().keys.pendingKeys(store),
    ]);
    if (useVault.getState().phase !== "open") {
      set({
        bundle,
        pendingKeys,
        accountId: session.userId,
        accountKind: "cloud",
        hasLocalVault: readAccountRegistry().accounts.some((entry) => entry.kind === "local"),
        phase: bundle || pendingKeys ? "locked" : "setup",
      });
    }
    return store;
  }

  private isPostRefreshStale(params: {
    sessionEpoch: number;
    accountEpoch: number;
    openedUnbound: boolean;
    expectedSession: Session | null;
  }) {
    const { sessionEpoch, accountEpoch, openedUnbound, expectedSession } = params;
    return (
      sessionEpoch !== this.runtime.sessionGeneration ||
      (!openedUnbound && accountEpoch !== this.runtime.accountGeneration) ||
      useVault.getState().session !== expectedSession
    );
  }

  private async acceptRefreshedStoreSession(params: {
    session: Session;
    sessionEpoch: number;
    accountEpoch: number;
    expectedSession: Session | null;
  }) {
    const { session, sessionEpoch, accountEpoch, expectedSession } = params;
    const openedUnbound = this.runtime.store === null;
    const store = this.runtime.store ?? (await this.openBoundStoreForSession(session));
    if (!openedUnbound && this.isStaleSessionRefresh(sessionEpoch, accountEpoch, expectedSession))
      return null;
    if (!(await this.acceptSession(store, session))) {
      if (openedUnbound) this.runtime.closeStore();
      if (openedUnbound || !this.isStaleSessionRefresh(sessionEpoch, accountEpoch, expectedSession))
        this.clearCloudSession();
      throw new Error("このローカル保管庫は別のアカウントに接続されています");
    }
    return { store, openedUnbound };
  }

  private async applyRefreshedSession(
    session: Session,
    sessionEpoch: number,
    accountEpoch: number,
    expectedSession: Session | null,
  ): Promise<SessionRefreshResult> {
    if (this.isStaleSessionRefresh(sessionEpoch, accountEpoch, expectedSession))
      return { status: "stale" };
    const accepted = await this.acceptRefreshedStoreSession({
      session,
      sessionEpoch,
      accountEpoch,
      expectedSession,
    });
    if (!accepted) return { status: "stale" };
    this.runtime.serverSessionConfirmedEnded = false;
    const { fingerprint, request } = await this.sessionApproval(accepted.store, session);
    if (
      this.isPostRefreshStale({
        sessionEpoch,
        accountEpoch,
        openedUnbound: accepted.openedUnbound,
        expectedSession,
      })
    )
      return { status: "stale" };
    const previousSession = useVault.getState().session;
    this.syncSessionState(session, fingerprint, request);
    await reconcileSessionDisplayName(this.runtime, accepted.store, session, previousSession);
    return { status: session.approved ? "approved" : "pending", session };
  }

  private async handleRefreshUnauthorized(
    error: ApiError,
    sessionEpoch: number,
    accountEpoch: number,
    expectedSession: Session | null,
  ) {
    if (this.isStaleSessionRefresh(sessionEpoch, accountEpoch, expectedSession)) return;
    this.runtime.serverSessionConfirmedEnded = true;
    if (isDeviceRevokedError(error) && (expectedSession || useVault.getState().phase !== "open")) {
      await this.lockRevokedDevice(Boolean(expectedSession));
      return;
    }
    this.clearCloudSession();
  }

  refreshSessionStatus = async (): Promise<SessionRefreshResult> => {
    if (readAccountRegistry().pendingLogoutAccountId) return { status: "expired" };
    return withSessionChange(async () => {
      if (readAccountRegistry().pendingLogoutAccountId) return { status: "expired" };
      const sessionEpoch = this.runtime.sessionGeneration;
      const accountEpoch = this.runtime.accountGeneration;
      const expectedSession = useVault.getState().session;
      try {
        const session = await api.v1.me();
        return await this.applyRefreshedSession(
          session,
          sessionEpoch,
          accountEpoch,
          expectedSession,
        );
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) throw error;
        await this.handleRefreshUnauthorized(error, sessionEpoch, accountEpoch, expectedSession);
        return { status: "expired" };
      }
    });
  };

  refreshSession = async () => {
    const result = await this.refreshSessionStatus();
    return result.status === "approved" || result.status === "pending" ? result.session : null;
  };

  private async cleanupUnboundAccountId(store: LocalStore | null) {
    if (!store) return;
    await store.transaction("rw", store.meta, async () => {
      if (!(await store.bundle()) && !(await this.related().keys.pendingKeys(store))) {
        await store.meta.delete("userId");
        set({ accountId: undefined });
      }
    });
  }

  private async rememberLocalRevocation(
    store: LocalStore | null,
    session: Session | null,
    accountId?: string,
  ) {
    if (!store) return;
    const account = session?.userId ?? accountId;
    const identity = session ?? (await loadDeviceIdentity(store));
    if (account && identity) {
      await rememberRevokedDevices(store, account, [identity.deviceId]);
      set({ deviceRevoked: true });
    }
  }

  private async performRevokedDeviceLock(broadcast: boolean, remember: boolean) {
    const store = this.runtime.store;
    const { session, accountId } = useVault.getState();
    if (broadcast) this.runtime.lockChannel?.postMessage("device-revoked");
    this.clearCloudSession();
    const locking = this.actions().lockVault(false, false);
    const epoch = this.runtime.lockGeneration;
    await Promise.all([
      locking,
      remember ? this.rememberLocalRevocation(store, session, accountId) : undefined,
    ]);
    await this.cleanupUnboundAccountId(store);
    if (
      epoch === this.runtime.lockGeneration &&
      useVault.getState().phase !== "open" &&
      !useVault.getState().session
    ) {
      set({ approvalNotice: DEVICE_REVOKED_NOTICE });
    }
  }

  lockRevokedDevice = (broadcast = true, remember = true): Promise<void> => {
    if (this.runtime.revokingLock) return this.runtime.revokingLock;
    const task = this.performRevokedDeviceLock(broadcast, remember).finally(() => {
      if (this.runtime.revokingLock === task) this.runtime.revokingLock = undefined;
    });
    this.runtime.revokingLock = task;
    return task;
  };

  disconnect = async (all = false) => {
    await this.runtime.initializing;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    const store = this.runtime.store;
    if (all) await reauthenticate(store);
    await withSessionChange(async () => {
      await (all ? api.v1.sessions.revoke() : api.v1.logout());
      this.runtime.serverSessionConfirmedEnded = true;
      this.clearCloudSession();
      this.runtime.lockChannel?.postMessage("session");
      await this.cleanupUnboundAccountId(store);
    });
  };

  clearCloudSession = (approvalNotice?: string) => {
    incomingApproval.clear();
    this.runtime.sessionGeneration++;
    this.runtime.clearOobApproval();
    this.runtime.approvalCheck = undefined;
    this.clearPendingPasskey();
    this.actions().resetSyncQueue();
    this.runtime.stopWatching?.();
    this.runtime.stopWatching = undefined;
    this.runtime.socket?.close();
    this.runtime.socket = undefined;
    this.runtime.stopWatchingDevices?.();
    this.runtime.stopWatchingDevices = undefined;
    this.runtime.deviceSocket?.close();
    this.runtime.deviceSocket = undefined;
    this.runtime.ignoringDeviceExpiry = false;
    this.runtime.selfRevokedPending = false;
    const state = useVault.getState();
    set({
      session: null,
      approvalRequest: undefined,
      syncStatus: "この端末に保存",
      approvalNotice,
      ...(!state.bundle && !state.pendingKeys ? { accountId: undefined } : {}),
    });
  };
}

function sessionEnvelopeKey(session: Session) {
  const envelope = session.encryptedDisplayName;
  return envelope ? `${envelope.iv}:${envelope.data}` : "";
}

function deviceScopeChanged(previous: Session | null, next: Session) {
  return (
    previous !== null && (previous.userId !== next.userId || previous.deviceId !== next.deviceId)
  );
}

function sessionChanged(previous: Session | null, next: Session) {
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
