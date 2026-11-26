import {
  assertPasskey,
  loginWithPasskey,
  reauthenticate,
  registerPasskey,
  registerSpare,
  withSessionChange,
  type PasskeyKey,
} from "@/application/account/passkeys.client";
import {
  maybeUploadSelfGrant,
  unwrapWithPrfOrGrant,
} from "@/application/account/vault-passkey-grants.client";
import { writeBackup, readBackup, restoreMissing } from "@/application/backup/backup.client";
import {
  type ApprovalCommit,
  verifyApprovalConfirmation,
} from "@/application/devices/device-approval.client";
import {
  claimDeviceGrant,
  createSelfDeviceGrant,
  loadDeviceIdentity,
  openRuntimeVak,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import {
  type ApprovalRequest,
  consumeApprovalRequest,
  loadApprovalRequest,
  prepareApprovalRequest,
  rememberRevokedDevices,
} from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import {
  DEVICE_REVOKED_NOTICE,
  isDeviceRevokedError,
  isReauthRequiredError,
} from "@/application/vault-core.client";
import {
  type ApprovalCheckOutcome,
  type SealedVak,
  type VaultRuntime,
  db,
  useVault,
} from "@/application/vault-state.client";
import { ApiError, api } from "@veylo/api-client";
import {
  type DeviceKeyPair,
  addPasskeyWrapWithAccessKey,
  changePassword,
  enableDeviceKeyAccess,
  unlock,
  unwrapAccessKeyWithPasskey,
  unwrapAccessKeyWithRecovery,
  unwrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import {
  type DeviceKeyGrant,
  type KeyBundle,
  type KeyResponse,
  type Session,
  idSchema,
  keyResponseSchema,
  preservesRecoveryKeys,
  requireValue,
} from "@veylo/shared";

const set = useVault.setState;
const MISSING_GRANT_MESSAGE =
  "この端末の鍵共有がまだありません。復旧キーで保管庫を開いてください（解除後はパスキーだけで開けます）";
const APPROVAL_INVALID_NOTICE =
  "この端末の承認リクエストは拒否されたか、無効になりました。もう一度ログインしてください。";
const APPROVAL_CONFIRMATION_REQUIRED = "承認済み端末から受け取った承認確認情報を入力してください";
const APPROVED_PASSKEY_NOTICE =
  "この端末が承認されました。パスキーで再認証して保管庫を解除してください。";
const APPROVED_MISSING_GRANT_NOTICE =
  "この端末が承認されました。鍵共有がまだ保存されていないため、パスキーで再認証するか、復旧キーで保管庫を解除してください。";
const APPROVED_PASSWORD_NOTICE =
  "この端末が承認されました。マスターパスワードを入力して保管庫を解除してください。";

type SessionRefreshResult =
  | { status: "approved"; session: Session }
  | { status: "pending"; session: Session }
  | { status: "expired" }
  | { status: "stale" };

export class VaultAccount {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}

  connect = async (mode: "register" | "login", recoveryKey?: string, passkeyName?: string) => {
    await this.runtime.initializing;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    if (!navigator.onLine) throw new Error("パスキーで開くにはインターネット接続が必要です");
    if (mode === "login" && this.runtime.pendingPasskey && useVault.getState().session?.approved) {
      await this.finishLogin();
      return;
    }
    const epoch = this.runtime.lockGeneration;
    const connected = await withSessionChange(() =>
      this.establishCloudSession(mode, recoveryKey, passkeyName, epoch),
    );
    if (!connected.approved) return;
    if (mode === "login") await this.finishLogin();
    else await this.actions().syncNow();
  };

  private async reauthenticateAndSyncKeys(epoch: number) {
    const credential = await assertPasskey(true);
    this.actions().assertNotLocked(epoch);
    await this.actions().connectKeys();
    return credential;
  }

  private async unlockApprovedSession(epoch: number) {
    const session = useVault.getState().session;
    if (!session?.approved) throw new Error("同期にはパスキーでログインしてください");
    if (await this.requiresApproval(session)) throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    const credential = await this.reauthenticateAndSyncKeys(epoch);
    this.actions().assertNotLocked(epoch);
    const { pendingKeys, bundle } = useVault.getState();
    const target = pendingKeys?.bundle ?? bundle;
    if (!target?.passkeyAccess) throw new Error("パスキー解除に対応していない保管庫です");
    const vakBytes = await unwrapWithPrfOrGrant(target, credential, session, bundle);
    if (!vakBytes) throw new Error(MISSING_GRANT_MESSAGE);
    try {
      this.actions().assertNotLocked(epoch);
      await this.actions().openWithAccessKey(vakBytes, epoch, pendingKeys);
      await maybeUploadSelfGrant(session, vakBytes, target.passkeyAccess.keyVersion);
    } finally {
      vakBytes.fill(0);
    }
  }

  unlockWithPasskey = async () => {
    await this.runtime.initializing;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    if (!navigator.onLine) throw new Error("パスキーで解除するにはインターネット接続が必要です");
    if (await this.resumePendingUnlock()) return;
    const epoch = this.runtime.lockGeneration;
    try {
      await withSessionChange(() => this.unlockApprovedSession(epoch));
    } catch (error) {
      if (isDeviceRevokedError(error)) await this.lockRevokedDevice(true);
      else if (error instanceof ApiError && error.status === 401) this.clearCloudSession();
      throw error;
    }
    this.actions().syncInBackground();
  };

  private async resumePendingUnlock() {
    const { session } = useVault.getState();
    if (!this.runtime.pendingPasskey || !session?.approved) return false;
    if (await this.requiresApproval(session)) throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    await this.finishLogin();
    return true;
  }

  private applyConnectedSession(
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

  private async establishCloudSession(
    mode: "register" | "login",
    recoveryKey: string | undefined,
    passkeyName: string | undefined,
    epoch: number,
  ) {
    this.clearPendingPasskey();
    const priorIdentity = mode === "login" ? await loadDeviceIdentity() : undefined;
    const { session, key, bundle, deviceFingerprint } = await this.authenticateVault(
      mode,
      recoveryKey,
      passkeyName,
      epoch,
    );
    if (!(await this.acceptSession(session))) {
      this.clearCloudSession();
      await api.v1.logout();
      this.runtime.lockChannel?.postMessage("session");
      throw new Error("このローカル保管庫は別のアカウントに接続されています");
    }
    if (bundle?.passkeyAccess) {
      await this.saveKeyBundle(bundle, 1);
      set({ bundle });
    }
    const approvalRequest =
      mode === "login" ? (await this.sessionApproval(session, priorIdentity)).request : undefined;
    this.applyConnectedSession(session, deviceFingerprint, approvalRequest);
    if (mode === "login" && epoch === this.runtime.lockGeneration)
      this.rememberPendingUnlock(session, epoch, key);
    this.runtime.lockChannel?.postMessage("session");
    return session;
  }

  private async authenticateVault(
    mode: "register" | "login",
    recoveryKey: string | undefined,
    passkeyName: string | undefined,
    epoch: number,
  ): Promise<{
    session: Session;
    key?: PasskeyKey;
    bundle?: KeyBundle;
    deviceFingerprint?: string;
  }> {
    const local = await db.bundle();
    if (mode === "login") {
      const expectedUserId =
        local?.id ?? idSchema.optional().parse((await db.meta.get("userId"))?.value);
      const res = await loginWithPasskey(expectedUserId);
      return { session: res.session, key: res.key, deviceFingerprint: res.devicePair.fingerprint };
    }
    if (!local) throw new Error("先にこの端末で保管庫を作成してください");
    if (!recoveryKey) throw new Error("同期を設定するには復旧キーを入力してください");
    let nextSealedVak: SealedVak | undefined;
    const res = await registerPasskey(
      local,
      async (credential, devicePair) => {
        const {
          bundle: next,
          vakBytes,
          recoveryPublicKey,
        } = await enableDeviceKeyAccess(local, recoveryKey, this.runtime.keys, credential);
        try {
          this.actions().assertNotLocked(epoch);
          const accessKeyVersion = next.passkeyAccess?.keyVersion ?? 1;
          const deviceGrant = await createSelfDeviceGrant(
            devicePair,
            next.id,
            vakBytes,
            accessKeyVersion,
          );
          nextSealedVak = await sealRuntimeVak(vakBytes, accessKeyVersion);
          return { bundle: next, recoveryPublicKey, deviceGrant };
        } finally {
          vakBytes.fill(0);
        }
      },
      passkeyName,
    );
    this.runtime.sealedVak = nextSealedVak;
    return {
      session: res.session,
      bundle: res.bundle,
      deviceFingerprint: res.devicePair.fingerprint,
    };
  }

  private async finishLogin() {
    await this.actions().syncNow();
    await this.continuePasskeyOpen(true);
  }

  private rememberPendingUnlock(session: Session, epoch: number, credential?: PasskeyKey) {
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

  private async unwrapForAutoOpen(
    ready: NonNullable<ReturnType<VaultAccount["canAutoOpen"]>>,
    explicit: boolean,
    localBundle?: KeyBundle,
  ) {
    try {
      return await unwrapWithPrfOrGrant(
        ready.target,
        ready.proof.credential,
        ready.session,
        localBundle,
      );
    } catch (error) {
      if (!explicit && isReauthRequiredError(error)) return;
      throw error;
    }
  }

  private async requiresApproval(session: Session) {
    return Boolean((await loadApprovalRequest(session)) || !(await db.bundle()));
  }

  private async continuePasskeyOpen(explicit = false) {
    const { session } = useVault.getState();
    if (!session || (await this.requiresApproval(session))) return;
    const proof = this.runtime.pendingPasskey;
    this.clearPendingPasskey();
    const state = useVault.getState();
    const ready = this.canAutoOpen(state, proof);
    if (!ready) return;
    this.actions().assertNotLocked(ready.proof.epoch);
    const vakBytes = await this.unwrapForAutoOpen(ready, explicit, state.bundle);
    if (!vakBytes) {
      if (explicit) throw new Error(MISSING_GRANT_MESSAGE);
      return;
    }
    try {
      this.actions().assertNotLocked(ready.proof.epoch);
      await this.actions().openWithAccessKey(vakBytes, ready.proof.epoch, state.pendingKeys);
      await maybeUploadSelfGrant(ready.session, vakBytes, ready.target.passkeyAccess?.keyVersion);
    } finally {
      vakBytes.fill(0);
    }
    this.actions().syncInBackground();
  }

  renewDeviceApproval = async () => {
    const { session } = useVault.getState();
    const identity = await loadDeviceIdentity();
    if (!session || !identity || !(await loadApprovalRequest(session)))
      throw new Error("端末の承認を開始するにはログインしてください");
    const approvalRequest = await prepareApprovalRequest(session, identity, "renew");
    if (useVault.getState().session === session)
      set({ approvalRequest, approvalNotice: undefined });
  };

  confirmDeviceApproval = async (confirmation: string) => {
    if (!confirmation.trim()) throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    await this.refreshSession();
    const { session } = useVault.getState();
    if (!session?.approved) throw new Error("承認済みの端末でこの端末を承認してください");
    const epoch = this.runtime.lockGeneration;
    try {
      await withSessionChange(() => this.openConfirmedDevice(session, confirmation, epoch));
      this.actions().syncInBackground();
    } catch (error) {
      if (isDeviceRevokedError(error)) await this.lockRevokedDevice(true);
      throw error;
    }
  };

  private async openConfirmedDevice(session: Session, confirmation: string, epoch: number) {
    const request = await loadApprovalRequest(session);
    if (!request) throw new Error("この端末の承認リクエストは確認済みか、有効ではありません");
    const credential = await this.approvalCredential(session, epoch);
    this.actions().assertNotLocked(epoch);
    await this.actions().connectKeys();
    this.actions().assertNotLocked(epoch);
    const { keys, identity } = await this.confirmationTarget(session, request);
    const keyVersion = requireValue(keys.bundle.passkeyAccess).keyVersion ?? 1;
    const claimed = await claimDeviceGrant(identity, keyVersion);
    const pin = await verifyApprovalConfirmation(request, confirmation, claimed, keys);
    const vakBytes = await unwrapVaultAccessKeyForDevice({
      grant: claimed.grant,
      userId: request.userId,
      approverPublicKey: pin.signPublicKey,
      targetDevice: identity,
      expectedAccessKeyVersion: keyVersion,
    });
    try {
      if (credential) await this.verifyApprovalPrf(keys.bundle, credential, vakBytes);
      this.actions().assertNotLocked(epoch);
      await this.actions().openWithAccessKey(vakBytes, epoch, keys, { request, pin });
      await maybeUploadSelfGrant(session, vakBytes, claimed.grant.accessKeyVersion, true);
    } finally {
      vakBytes.fill(0);
    }
  }

  private async approvalCredential(session: Session, epoch: number) {
    const proof = this.runtime.pendingPasskey;
    if (
      proof?.epoch === epoch &&
      proof.session.deviceId === session.deviceId &&
      proof.session.userId === session.userId
    )
      return proof.credential;
    return assertPasskey(true);
  }

  private async confirmationTarget(session: Session, request: ApprovalRequest) {
    const keys = await this.pendingKeys();
    const identity = await loadDeviceIdentity();
    if (
      !keys ||
      identity?.deviceId !== request.deviceId ||
      identity.fingerprint !== request.fingerprint ||
      useVault.getState().session !== session
    )
      throw new Error("端末の承認リクエストまたは鍵が変更されました");
    return { keys, identity };
  }

  private async verifyApprovalPrf(bundle: KeyBundle, credential: PasskeyKey, vakBytes: Uint8Array) {
    const prfVak = await unwrapAccessKeyWithPasskey(bundle, credential).catch(() => null);
    if (!prfVak) return; // A passkey without a wrap for this generation uses the verified Grant.
    try {
      if (!prfVak.every((value, index) => value === vakBytes[index]))
        throw new Error("パスキーと端末の鍵共有が一致しません");
    } finally {
      prfVak.fill(0);
    }
  }

  private canAutoOpen(
    state: ReturnType<typeof useVault.getState>,
    proof: VaultRuntime["pendingPasskey"],
  ) {
    if (state.phase !== "locked" || !state.session?.approved || !proof) return;
    if (!currentPasskeyAccess(state.bundle, state.pendingKeys)) return;
    return this.matchAutoOpenTarget(
      proof,
      state.session,
      state.pendingKeys?.bundle ?? state.bundle,
    );
  }

  private matchAutoOpenTarget(
    proof: NonNullable<VaultRuntime["pendingPasskey"]>,
    session: Session,
    target: KeyBundle | undefined,
  ) {
    if (
      !target ||
      proof.session.deviceId !== session.deviceId ||
      proof.session.userId !== session.userId
    )
      return;
    return { proof, session, target };
  }

  private async publishMigratedPasskeyBundle(
    previous: KeyBundle,
    next: KeyBundle,
    vakBytes: Uint8Array,
    recoveryPublicKey: string,
  ) {
    const baseVersion = await this.keyBaseVersion(previous);
    const identity = await loadDeviceIdentity();
    const session = useVault.getState().session;
    const grants: DeviceKeyGrant[] = [];
    if (identity && session?.deviceId === identity.deviceId) {
      grants.push(
        await createSelfDeviceGrant(
          identity,
          next.id,
          vakBytes,
          next.passkeyAccess?.keyVersion ?? 1,
        ),
      );
    }
    const { version } = await api.v1.keys.update({
      bundle: next,
      baseVersion,
      recoveryPublicKey,
      ...(grants.length ? { grants } : {}),
    });
    this.runtime.sealedVak = await sealRuntimeVak(vakBytes, next.passkeyAccess?.keyVersion ?? 1);
    await this.commitPasskeyBundle(next, version);
  }

  migrateToPasskey = async (recoveryKey: string) => {
    await this.actions().requireKeyChangeCloud();
    const epoch = this.runtime.lockGeneration;
    const bundle = requireValue(await db.bundle());
    await withSessionChange(async () => {
      const credential = await assertPasskey(true);
      if (credential && bundle.passkeyAccess?.credentials.some(({ id }) => id === credential.id))
        return;
      const {
        bundle: next,
        vakBytes,
        recoveryPublicKey,
      } = await enableDeviceKeyAccess(bundle, recoveryKey, this.runtime.keys, credential);
      try {
        this.actions().assertNotLocked(epoch);
        await this.publishMigratedPasskeyBundle(bundle, next, vakBytes, recoveryPublicKey);
      } finally {
        vakBytes.fill(0);
      }
    });
  };

  private async resolveVakForSpare(bundle: KeyBundle, recoveryKey?: string) {
    if (this.runtime.sealedVak) return openRuntimeVak(this.runtime.sealedVak);
    if (!recoveryKey) throw new Error("復旧キーを入力してください");
    const vakBytes = await unwrapAccessKeyWithRecovery(bundle, recoveryKey);
    try {
      this.runtime.sealedVak = await sealRuntimeVak(
        vakBytes,
        bundle.passkeyAccess?.keyVersion ?? 1,
      );
      return vakBytes;
    } catch (error) {
      vakBytes.fill(0);
      throw error;
    }
  }

  addPasskey = async (recoveryKey?: string, passkeyName?: string) => {
    await this.actions().requireKeyChangeCloud();
    const bundle = requireValue(await db.bundle());
    const epoch = this.runtime.lockGeneration;
    await withSessionChange(async () => {
      await assertPasskey(false);
      if (!bundle.passkeyAccess) return registerSpare({ passkeyName });
      const vakBytes = await this.resolveVakForSpare(bundle, recoveryKey);
      let candidate: KeyBundle | undefined;
      try {
        const result = await registerSpare({
          passkeyName,
          prepareUnlock: async (credential) => {
            candidate = await addPasskeyWrapWithAccessKey(
              bundle,
              vakBytes,
              credential,
              this.runtime.keys,
            );
            this.actions().assertNotLocked(epoch);
            return { bundle: candidate, baseVersion: await this.keyBaseVersion(bundle) };
          },
        });
        if (result && candidate) await this.commitPasskeyBundle(candidate, result.version);
      } finally {
        vakBytes.fill(0);
      }
    });
  };

  private async keyBaseVersion(previous: KeyBundle) {
    return db.transaction("r", db.meta, async () => {
      if (JSON.stringify(await db.bundle()) !== JSON.stringify(previous))
        throw new Error("別の端末で鍵が更新されました。同期してからもう一度お試しください");
      return Number((await db.meta.get("keyVersion"))?.value ?? 0);
    });
  }

  private async commitPasskeyBundle(next: KeyBundle, version: number) {
    await this.saveKeyBundle(next, version);
    set({ bundle: next });
    this.runtime.lockChannel?.postMessage("session");
  }

  revokePasskey = (id: string) =>
    withSessionChange(async () => {
      await assertPasskey(false);
      const res = await api.v1.auth.passkeys.revoke(id);
      if (res.sessionEnded !== false) {
        this.clearCloudSession();
        this.runtime.lockChannel?.postMessage("session");
        await this.actions().lockVault();
        return;
      }
      await this.actions().syncNow();
    });

  private async acceptSession(session: Session) {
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

  private async sessionApproval(session: Session, priorIdentity?: DeviceKeyPair) {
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

  private refreshSessionStatus = async (): Promise<SessionRefreshResult> => {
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

  saveKeyBundle = async (
    bundle: KeyBundle,
    version?: number,
    verified?: KeyResponse,
    approval?: ApprovalCommit,
  ) => {
    await db.transaction("rw", db.meta, async () => {
      if (version !== undefined)
        await this.validateRemoteBundle(bundle, version, await db.bundle());
      if (verified && JSON.stringify(await this.pendingKeys()) !== JSON.stringify(verified))
        throw new Error("別のタブで鍵が更新されました。もう一度解除してください");
      if (approval) {
        if (approval.request.userId !== bundle.id) throw new Error("アカウントと鍵が一致しません");
        await this.assertApprovalSession(approval.request);
        await consumeApprovalRequest(approval.request, approval.pin);
      }
      await db.meta.put({ key: "bundle", value: bundle });
      if (version !== undefined) await db.meta.put({ key: "keyVersion", value: version });
      await db.meta.delete("pendingKeys");
    });
    set({ pendingKeys: undefined, ...(approval ? { approvalRequest: undefined } : {}) });
  };

  private async assertApprovalSession(request: ApprovalRequest) {
    const { session } = useVault.getState();
    const identity = await loadDeviceIdentity();
    if (
      !session?.approved ||
      session.userId !== request.userId ||
      session.deviceId !== request.deviceId ||
      identity?.deviceId !== request.deviceId ||
      identity.fingerprint !== request.fingerprint
    )
      throw new Error("端末の承認リクエストまたは鍵が変更されました");
  }

  private async validateRemoteBundle(
    bundle: KeyBundle,
    version: number,
    local: KeyBundle | undefined,
  ) {
    const storedVersion = (await db.meta.get("keyVersion"))?.value;
    const localVersion = Number(storedVersion ?? 0);
    if (version < localVersion) throw new Error("鍵バージョンの巻き戻しを検出しました");
    if (!local) return true;
    if (bundle.id !== local.id)
      throw new Error(
        "クラウドには別の保管庫があります。新しいブラウザプロファイルでログインしてください",
      );
    if (JSON.stringify(local) === JSON.stringify(bundle)) return storedVersion !== version;
    if (localVersion > 0 && version === localVersion)
      throw new Error("鍵データの差し替えを検出しました");
    assertRecoveryPaths(local, bundle);
    return true;
  }

  pendingKeys = async () =>
    keyResponseSchema.optional().parse((await db.meta.get("pendingKeys"))?.value);

  connectKeys = async () => {
    const session = useVault.getState().session;
    const remote = await api.v1.keys.get();
    if (useVault.getState().session !== session) return;
    const pending = await db.transaction("rw", db.meta, async () => {
      const bound = session?.userId ?? (await db.meta.get("userId"))?.value;
      if (bound && bound !== remote.bundle.id) throw new Error("アカウントと鍵が一致しません");
      const local = await db.bundle();
      const update = await this.validateRemoteBundle(remote.bundle, remote.version, local);
      const approval = session && (await loadApprovalRequest(session));
      if (!approval && JSON.stringify(local) === JSON.stringify(remote.bundle)) {
        if (update) await db.meta.put({ key: "keyVersion", value: remote.version });
        await db.meta.delete("pendingKeys");
        return;
      }
      await db.meta.put({ key: "pendingKeys", value: remote });
      return remote;
    });
    if (!pending) {
      set((state) => ({
        bundle: remote.bundle,
        pendingKeys: undefined,
        phase: state.phase === "setup" ? "locked" : state.phase,
      }));
      return;
    }
    if (useVault.getState().phase === "open") await this.actions().lockVault();
    if (useVault.getState().session === session) set({ pendingKeys: pending, phase: "locked" });
  };

  private noticeAfterApproval(wasPending: boolean, session: Session) {
    const state = useVault.getState();
    if (state.phase === "open") {
      if (state.approvalNotice) set({ approvalNotice: undefined });
      return;
    }
    if (state.approvalRequest) {
      set({ approvalNotice: APPROVAL_CONFIRMATION_REQUIRED });
      return;
    }
    if (wasPending) {
      set({ approvalNotice: approvedUnlockNotice(state, session) });
      return;
    }
    if (session.hasGrant && state.approvalNotice === APPROVED_MISSING_GRANT_NOTICE)
      set({ approvalNotice: APPROVED_PASSKEY_NOTICE });
  }

  private clearPendingNotice(wasPending: boolean) {
    if (wasPending && useVault.getState().approvalNotice) set({ approvalNotice: undefined });
  }

  private async completeApprovedCheck(
    wasPending: boolean,
    session: Session,
    reportUnlockError: boolean,
  ) {
    await this.actions().syncNow();
    try {
      await this.continuePasskeyOpen();
    } catch (error) {
      if (!reportUnlockError) throw error;
      this.actions().reportSyncFailure(error);
    }
    this.noticeAfterApproval(wasPending, session);
  }

  private async runCheckApproval(
    treatAsPending: boolean,
    reportUnlockError: boolean,
  ): Promise<ApprovalCheckOutcome> {
    const wasPending = treatAsPending || useVault.getState().session?.approved === false;
    const result = await this.refreshSessionStatus();
    if (result.status === "stale") return "stale";
    if (result.status === "pending") {
      this.clearPendingNotice(wasPending);
      return "pending";
    }
    if (result.status === "expired") {
      if (wasPending) set({ approvalNotice: APPROVAL_INVALID_NOTICE });
      return "expired";
    }
    await this.completeApprovedCheck(wasPending, result.session, reportUnlockError);
    return "confirmed";
  }

  private checkApprovalStatus(
    treatAsPending = false,
    reportUnlockError = false,
  ): Promise<ApprovalCheckOutcome> {
    const epoch = this.runtime.sessionGeneration;
    if (this.runtime.approvalCheck?.epoch === epoch) return this.runtime.approvalCheck.promise;
    const promise = this.runCheckApproval(treatAsPending, reportUnlockError).finally(() => {
      if (this.runtime.approvalCheck?.promise === promise) this.runtime.approvalCheck = undefined;
    });
    this.runtime.approvalCheck = { epoch, promise };
    return promise;
  }

  checkApproval = async () => {
    const outcome = await this.checkApprovalStatus();
    if (outcome === "confirmed") return true;
    if (outcome === "stale") return Boolean(useVault.getState().session?.approved);
    return false;
  };

  handlePendingApprovalOutcome = async (
    _status: "approved" | "rejected" | "revoked",
  ): Promise<"confirmed" | "pending" | "expired"> => {
    const outcome = await this.checkApprovalStatus(true, true);
    return outcome === "stale" ? "confirmed" : outcome;
  };

  verifyMaster = async (password: string, recovery = false) => {
    const b = useVault.getState().bundle;
    if (!b) throw new Error("保管庫がありません");
    (await unlock(b, password, recovery)).clear();
  };

  private isRegisteredVault = async () => {
    const [userId, keyVersion, bundle] = await Promise.all([
      db.meta.get("userId"),
      db.meta.get("keyVersion"),
      db.bundle(),
    ]);
    return Boolean(userId?.value || keyVersion?.value || bundle?.passkeyAccess);
  };

  requireKeyChangeCloud = async () => {
    const registered = await this.isRegisteredVault();
    const { session } = useVault.getState();
    if ((registered || session) && (!session?.approved || !navigator.onLine))
      throw new Error(
        "クラウド登録済みの保管庫の鍵変更には、端末管理でログイン・端末承認を行い、オンラインで操作してください",
      );
    if (useVault.getState().pendingKeys)
      throw new Error("クラウドの鍵で保管庫を解除してから鍵を変更してください");
    return !!session;
  };

  updatePassword = async (old: string, password: string, recovery = false) => {
    const bundle = useVault.getState().bundle;
    if (!bundle) return;
    const cloud = await this.requireKeyChangeCloud();
    const next = await changePassword(bundle, old, password, recovery);
    let version: number | undefined;
    if (cloud) {
      await reauthenticate();
      const baseVersion = Number((await db.meta.get("keyVersion"))?.value ?? 0);
      const result = await api.v1.keys.update({ bundle: next, baseVersion });
      version = result.version;
    }
    await this.saveKeyBundle(next, version);
    set({ bundle: next });
  };

  backup = async (password: string, recovery = false) => {
    window.dispatchEvent(new Event("veylo:flush"));
    await this.verifyMaster(password, recovery);
    await this.runtime.writes;
    this.actions().assertSaved();
    await this.actions().syncForBackup();
    const bundle = await db.bundle();
    return writeBackup(db, requireValue(bundle), this.runtime.keys, this.actions().loadAttachment);
  };

  restore = async (text: string, password: string, recovery = false) => {
    const epoch = this.runtime.lockGeneration;
    const existing = await db.bundle();
    const { backup: data, keys: restoredKeys } = await readBackup(
      text,
      password,
      recovery,
      existing,
    );
    try {
      this.actions().assertNotLocked(epoch);
      this.runtime.crdt = await import("@/application/pages/page-crdt.client"); // Import only missing items: restoring an old backup must never overwrite newer edits.
      await this.actions().acquireEditor(epoch);
      await restoreMissing(db, data);
      this.actions().assertNotLocked(epoch);
      this.runtime.keys.clear();
      this.runtime.sealedVak = undefined;
      this.runtime.keys = restoredKeys;
      this.runtime.generation++;
      set({ bundle: existing ?? data.bundle, phase: "open" });
      await this.actions().loadWorkspaces();
      await this.actions().refresh();
      this.actions().assertNotLocked(epoch);
    } catch (error) {
      restoredKeys.clear();
      if (epoch !== this.runtime.lockGeneration) throw error;
      this.runtime.keys.clear();
      this.runtime.sealedVak = undefined;
      this.actions().clearPages();
      this.runtime.generation++;
      this.actions().releaseEditor();
      const bundle = await db.bundle();
      set({
        bundle,
        phase: bundle || useVault.getState().pendingKeys ? "locked" : "setup",
        items: [],
        selected: null,
        workspaces: [],
        workspaceId: null,
      });
      throw error;
    }
  };

  private async cleanupUnboundAccountId() {
    await db.transaction("rw", db.meta, async () => {
      if (!(await db.bundle()) && !(await this.pendingKeys())) {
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

function approvedUnlockNotice(state: ReturnType<typeof useVault.getState>, session: Session) {
  const target = state.pendingKeys?.bundle ?? state.bundle;
  if (!target?.passkeyAccess) return APPROVED_PASSWORD_NOTICE;
  return session.hasGrant === false ? APPROVED_MISSING_GRANT_NOTICE : APPROVED_PASSKEY_NOTICE;
}

function currentPasskeyAccess(bundle: KeyBundle | undefined, pending: KeyResponse | undefined) {
  return (pending?.bundle ?? bundle)?.passkeyAccess;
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

function assertRecoveryPaths(local: KeyBundle, remote: KeyBundle) {
  if (local.passkeyAccess) {
    if (!remote.passkeyAccess)
      throw new Error("パスキー解除からパスワード解除への変更を拒否しました");
    if ((remote.passkeyAccess.keyVersion ?? 1) < (local.passkeyAccess.keyVersion ?? 1))
      throw new Error("鍵バージョンの巻き戻しを検出しました");
  }
  if (!preservesRecoveryKeys(local, remote))
    throw new Error("これまでの復旧キーで開ける鍵が同期データにありません");
}
