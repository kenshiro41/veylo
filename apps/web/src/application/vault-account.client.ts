import { type VaultRuntime, db, useVault } from "./vault-state.client";
import { type VaultActions } from "./vault-actions.client";
import { unlock, changePassword, enablePasskeyAccess } from "@veylo/crypto";
import {
  type KeyBundle,
  type KeyResponse,
  type Session,
  requireValue,
  idSchema,
  sessionSchema,
  keyResponseSchema,
  keyVersionSchema,
  preservesRecoveryKeys,
} from "@veylo/shared";
import { ApiError, request } from "@veylo/api-client";
import { writeBackup, readBackup, restoreMissing } from "./backup.client";
import {
  loginWithPasskey,
  registerPasskey,
  assertPasskey,
  missingPRF,
  reauthenticate,
  registerSpare,
  withSessionChange,
  type PasskeyKey,
} from "./passkeys.client";
const set = useVault.setState;
export class VaultAccount {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  connect = async (mode: "register" | "login", recoveryKey?: string) => {
    await this.runtime.initializing;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    if (!navigator.onLine) throw new Error("パスキーで開くにはインターネット接続が必要です");
    if (mode === "login" && this.runtime.pendingPasskey && useVault.getState().session?.approved) {
      await this.finishLogin();
      return;
    }
    const epoch = this.runtime.lockGeneration;
    const connected = await withSessionChange(async () => {
      this.clearPendingPasskey();
      const { session, key, bundle } = await this.authenticateVault(mode, recoveryKey, epoch);
      if (!(await this.acceptSession(session))) {
        this.clearCloudSession();
        await request("/logout", {});
        this.runtime.lockChannel?.postMessage("session");
        throw new Error("このローカル保管庫は別のアカウントに接続されています");
      }
      if (bundle?.passkeyAccess) {
        await this.saveKeyBundle(bundle, 1);
        set({ bundle });
      }
      set({ session, accountId: session.userId, error: "" });
      if (key && epoch === this.runtime.lockGeneration) this.rememberPasskey(key, session, epoch);
      this.runtime.lockChannel?.postMessage("session");
      return session;
    });
    if (!connected.approved) return;
    if (mode === "login") await this.finishLogin();
    else await this.actions().syncNow();
  };
  private async authenticateVault(
    mode: "register" | "login",
    recoveryKey: string | undefined,
    epoch: number,
  ): Promise<{ session: Session; key?: PasskeyKey; bundle?: KeyBundle }> {
    const local = await db.bundle();
    if (mode === "login") {
      const expectedUserId =
        local?.id ?? idSchema.optional().parse((await db.meta.get("userId"))?.value);
      return loginWithPasskey(expectedUserId);
    }
    return registerPasskey(
      local,
      recoveryKey && local
        ? (credential) => this.preparePasskeyBundle(local, recoveryKey, credential, epoch)
        : undefined,
    );
  }
  private async finishLogin() {
    await this.actions().syncNow();
    await this.continuePasskeyOpen(true);
  }
  private rememberPasskey(credential: PasskeyKey, session: Session, epoch: number) {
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
  private async continuePasskeyOpen(explicit = false) {
    const proof = this.runtime.pendingPasskey;
    this.clearPendingPasskey();
    const { session, phase, bundle, pendingKeys } = useVault.getState();
    if (phase !== "locked" || !session?.approved || !currentPasskeyAccess(bundle, pendingKeys))
      return;
    if (!proof) {
      if (explicit) throw new Error(missingPRF);
      return;
    }
    if (proof.session.deviceId !== session.deviceId || proof.session.userId !== session.userId)
      return;
    this.actions().assertNotLocked(proof.epoch);
    await this.actions().openWithPasskey(proof.credential);
    this.actions().syncInBackground();
  }
  private async preparePasskeyBundle(
    bundle: KeyBundle,
    recoveryKey: string,
    credential: PasskeyKey,
    epoch: number,
  ) {
    const next = await enablePasskeyAccess(bundle, recoveryKey, credential, this.runtime.keys);
    this.actions().assertNotLocked(epoch);
    return next;
  }
  migrateToPasskey = async (recoveryKey: string) => {
    await this.actions().requireKeyChangeCloud();
    const epoch = this.runtime.lockGeneration;
    const bundle = requireValue(await db.bundle());
    await withSessionChange(async () => {
      const credential = await assertPasskey(true);
      if (!credential) throw new Error(missingPRF);
      if (bundle.passkeyAccess?.credentials.some(({ id }) => id === credential.id)) return;
      const next = await this.preparePasskeyBundle(bundle, recoveryKey, credential, epoch);
      const baseVersion = await this.keyBaseVersion(bundle);
      const { version } = keyVersionSchema.parse(
        await request("/keys", { bundle: next, baseVersion }),
      );
      await this.commitPasskeyBundle(next, version);
    });
  };
  addPasskey = async (recoveryKey?: string) => {
    await this.actions().requireKeyChangeCloud();
    const bundle = requireValue(await db.bundle());
    const epoch = this.runtime.lockGeneration;
    await withSessionChange(async () => {
      await assertPasskey(false);
      if (!bundle.passkeyAccess) return registerSpare();
      if (!recoveryKey) throw new Error("復旧キーを入力してください");
      let candidate: KeyBundle | undefined;
      const result = await registerSpare(async (credential) => {
        candidate = await this.preparePasskeyBundle(bundle, recoveryKey, credential, epoch);
        return { bundle: candidate, baseVersion: await this.keyBaseVersion(bundle) };
      });
      await this.commitPasskeyBundle(
        requireValue(candidate),
        keyVersionSchema.parse(result).version,
      );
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
      await request(`/auth/passkeys/${encodeURIComponent(id)}/revoke`, {});
      this.clearCloudSession();
      this.runtime.lockChannel?.postMessage("session");
      await this.actions().lockVault();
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
  refreshSession = async () => {
    return withSessionChange(async () => {
      try {
        const session = sessionSchema.parse(await request("/me"));
        if (!(await this.acceptSession(session))) {
          this.clearCloudSession();
          throw new Error("このローカル保管庫は別のアカウントに接続されています");
        }
        const previous = useVault.getState().session;
        if (previous?.deviceId !== session.deviceId || previous.approved !== session.approved)
          set({ session, accountId: session.userId });
        return session;
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) throw error;
        this.clearCloudSession();
        return null;
      }
    });
  };
  saveKeyBundle = async (bundle: KeyBundle, version?: number, verified?: KeyResponse) => {
    await db.transaction("rw", db.meta, async () => {
      if (version !== undefined)
        await this.validateRemoteBundle(bundle, version, await db.bundle());
      if (verified) {
        if (JSON.stringify(await this.pendingKeys()) !== JSON.stringify(verified))
          throw new Error("別のタブで鍵が更新されました。もう一度解除してください");
      }
      await db.meta.put({ key: "bundle", value: bundle });
      if (version !== undefined) await db.meta.put({ key: "keyVersion", value: version });
      await db.meta.delete("pendingKeys");
    });
    set({ pendingKeys: undefined });
  };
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
    const remote = keyResponseSchema.parse(await request("/keys"));
    if (useVault.getState().session !== session) return;
    const pending = await db.transaction("rw", db.meta, async () => {
      const bound = session?.userId ?? (await db.meta.get("userId"))?.value;
      if (bound && bound !== remote.bundle.id) throw new Error("アカウントと鍵が一致しません");
      const local = await db.bundle();
      const update = await this.validateRemoteBundle(remote.bundle, remote.version, local);
      if (JSON.stringify(local) === JSON.stringify(remote.bundle)) {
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
  checkApproval = async () => {
    const session = await this.refreshSession();
    if (session?.approved) {
      await this.actions().syncNow();
      await this.continuePasskeyOpen();
    }
    return session?.approved ?? false;
  };
  verifyMaster = async (password: string, recovery = false) => {
    const b = useVault.getState().bundle;
    if (!b) throw new Error("保管庫がありません");
    (await unlock(b, password, recovery)).clear();
  };
  requireKeyChangeCloud = async () => {
    const registered =
      (await db.meta.get("userId"))?.value || (await db.meta.get("keyVersion"))?.value;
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
      const result = keyVersionSchema.parse(await request("/keys", { bundle: next, baseVersion }));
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
      this.runtime.crdt = await import("./page-crdt.client"); // Import only missing items: restoring an old backup must never overwrite newer edits.
      await this.actions().acquireEditor(epoch);
      await restoreMissing(db, data);
      this.actions().assertNotLocked(epoch);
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
  disconnect = async (all = false) => {
    await this.runtime.initializing;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    if (all) await reauthenticate();
    await withSessionChange(async () => {
      await request(all ? "/sessions/revoke" : "/logout", {});
      this.clearCloudSession();
      this.runtime.lockChannel?.postMessage("session");
      await db.transaction("rw", db.meta, async () => {
        if (!(await db.bundle()) && !(await this.pendingKeys())) {
          await db.meta.delete("userId");
          set({ accountId: undefined });
        }
      });
    });
  };
  clearCloudSession = () => {
    this.clearPendingPasskey();
    this.runtime.socket?.close();
    this.runtime.socket = undefined;
    set({ session: null, syncStatus: "この端末に保存" });
  };
}

function currentPasskeyAccess(bundle: KeyBundle | undefined, pending: KeyResponse | undefined) {
  return (pending?.bundle ?? bundle)?.passkeyAccess;
}

function assertRecoveryPaths(local: KeyBundle, remote: KeyBundle) {
  if (local.passkeyAccess && !remote.passkeyAccess)
    throw new Error("パスキー解除からパスワード解除への変更を拒否しました");
  if (!preservesRecoveryKeys(local, remote))
    throw new Error("これまでの復旧キーで開ける鍵が同期データにありません");
}
