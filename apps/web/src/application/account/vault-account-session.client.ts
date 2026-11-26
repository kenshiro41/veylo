import {
  reauthenticate,
  withSessionChange,
  type PasskeyKey,
} from "@/application/account/passkeys.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  type ApprovalRequest,
  loadApprovalRequest,
  prepareApprovalRequest,
  rememberRevokedDevices,
} from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { DEVICE_REVOKED_NOTICE, isDeviceRevokedError } from "@/application/vault-core.client";
import { type VaultRuntime, db, useVault } from "@/application/vault-state.client";
import { ApiError, api } from "@veylo/api-client";
import { type DeviceKeyPair } from "@veylo/crypto";
import { type Session } from "@veylo/shared";

const set = useVault.setState;

type SessionRefreshResult =
  | { status: "approved"; session: Session }
  | { status: "pending"; session: Session }
  | { status: "expired" }
  | { status: "stale" };

export class VaultAccountSession {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private related: () => { keys: VaultAccountKeys },
  ) {}

  applyConnectedSession(
    session: Session,
    deviceFingerprint: string | undefined,
    approvalRequest: ApprovalRequest | undefined,
  ) {
    const previous = useVault.getState().session;
    this.runtime.sessionGeneration++;
    this.runtime.approvalCheck = undefined;
    if (
      previous &&
      (previous.userId !== session.userId || previous.deviceId !== session.deviceId)
    ) {
      this.actions().resetSyncQueue();
    }
    set({
      session,
      accountId: session.userId,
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
      timer: setTimeout(this.clearPendingPasskey, 300_000),
    };
  }

  clearPendingPasskey = () => {
    clearTimeout(this.runtime.pendingPasskey?.timer);
    this.runtime.pendingPasskey = undefined;
  };

  async acceptSession(session: Session) {
    return db.transaction("rw", db.meta, async () => {
      const bundle = await db.bundle();
      const bound = (await db.meta.get("userId"))?.value;
      if ((bound && bound !== session.userId) || (bundle && bundle.id !== session.userId))
        return false;
      if (!bound) await db.meta.put({ key: "userId", value: session.userId });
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
    if (
      previous &&
      (previous.userId !== session.userId || previous.deviceId !== session.deviceId)
    ) {
      this.clearPendingPasskey();
      this.actions().resetSyncQueue();
    }
    const updatedSession = sessionChanged(previous, session);
    if (
      !updatedSession &&
      fp === deviceFingerprint &&
      previousRequest?.nonce === approvalRequest?.nonce
    )
      return;
    set({
      session: updatedSession ? session : previous,
      accountId: session.userId,
      approvalRequest,
      deviceFingerprint: fp,
    });
  }

  private isStaleSessionRefresh(sessionEpoch: number, expectedSession: Session | null) {
    return (
      sessionEpoch !== this.runtime.sessionGeneration ||
      useVault.getState().session !== expectedSession
    );
  }

  async sessionApproval(session: Session, priorIdentity?: DeviceKeyPair) {
    const identity = await loadDeviceIdentity();
    const changed = priorIdentity && identity && priorIdentity.fingerprint !== identity.fingerprint;
    const request =
      identity?.deviceId === session.deviceId
        ? await prepareApprovalRequest(session, identity, changed ? "changed-identity" : undefined)
        : await loadApprovalRequest(session);
    return { fingerprint: identity?.fingerprint ?? session.keyFingerprint ?? undefined, request };
  }

  private async applyRefreshedSession(
    session: Session,
    sessionEpoch: number,
    expectedSession: Session | null,
  ): Promise<SessionRefreshResult> {
    if (this.isStaleSessionRefresh(sessionEpoch, expectedSession)) return { status: "stale" };
    if (!(await this.acceptSession(session))) {
      if (!this.isStaleSessionRefresh(sessionEpoch, expectedSession)) this.clearCloudSession();
      throw new Error("このローカル保管庫は別のアカウントに接続されています");
    }
    const { fingerprint, request } = await this.sessionApproval(session);
    if (this.isStaleSessionRefresh(sessionEpoch, expectedSession)) return { status: "stale" };
    this.syncSessionState(session, fingerprint, request);
    return { status: session.approved ? "approved" : "pending", session };
  }

  private async handleRefreshUnauthorized(
    error: ApiError,
    sessionEpoch: number,
    expectedSession: Session | null,
  ) {
    if (this.isStaleSessionRefresh(sessionEpoch, expectedSession)) return;
    if (isDeviceRevokedError(error) && (expectedSession || useVault.getState().phase !== "open")) {
      await this.lockRevokedDevice(Boolean(expectedSession));
      return;
    }
    this.clearCloudSession();
  }

  refreshSessionStatus = async (): Promise<SessionRefreshResult> => {
    return withSessionChange(async () => {
      const sessionEpoch = this.runtime.sessionGeneration;
      const expectedSession = useVault.getState().session;
      try {
        const session = await api.v1.me();
        return await this.applyRefreshedSession(session, sessionEpoch, expectedSession);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) throw error;
        await this.handleRefreshUnauthorized(error, sessionEpoch, expectedSession);
        return { status: "expired" };
      }
    });
  };

  refreshSession = async () => {
    const result = await this.refreshSessionStatus();
    return result.status === "approved" || result.status === "pending" ? result.session : null;
  };

  private async cleanupUnboundAccountId() {
    await db.transaction("rw", db.meta, async () => {
      if (!(await db.bundle()) && !(await this.related().keys.pendingKeys())) {
        await db.meta.delete("userId");
        set({ accountId: undefined });
      }
    });
  }

  private async rememberLocalRevocation(session: Session | null, accountId?: string) {
    const account = session?.userId ?? accountId;
    const identity = session ?? (await loadDeviceIdentity());
    if (account && identity) await rememberRevokedDevices(account, [identity.deviceId]);
  }

  private async performRevokedDeviceLock(broadcast: boolean, remember: boolean) {
    const { session, accountId } = useVault.getState();
    if (broadcast) this.runtime.lockChannel?.postMessage("device-revoked");
    this.clearCloudSession();
    const locking = this.actions().lockVault(false, false);
    const epoch = this.runtime.lockGeneration;
    await Promise.all([
      locking,
      remember ? this.rememberLocalRevocation(session, accountId) : undefined,
    ]);
    await this.cleanupUnboundAccountId();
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
    if (all) await reauthenticate();
    await withSessionChange(async () => {
      await (all ? api.v1.sessions.revoke() : api.v1.logout());
      this.clearCloudSession();
      this.runtime.lockChannel?.postMessage("session");
      await this.cleanupUnboundAccountId();
    });
  };

  clearCloudSession = (approvalNotice?: string) => {
    this.runtime.sessionGeneration++;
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

function sessionChanged(previous: Session | null, next: Session) {
  if (!previous) return true;
  return (
    previous.userId !== next.userId ||
    previous.deviceId !== next.deviceId ||
    previous.approved !== next.approved ||
    previous.deviceKeyEnrolled !== next.deviceKeyEnrolled ||
    previous.hasGrant !== next.hasGrant ||
    previous.hasRecoveryKey !== next.hasRecoveryKey ||
    previous.keyFingerprint !== next.keyFingerprint
  );
}
