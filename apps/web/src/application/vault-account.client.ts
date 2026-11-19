import { type VaultRuntime, db, useVault } from "./vault-state.client";
import { type VaultActions } from "./vault-actions.client";
import { unlock, changePassword } from "@veylo/crypto";
import {
  type KeyBundle,
  type KeyResponse,
  type Session,
  requireValue,
  sessionSchema,
  keyResponseSchema,
  keyVersionSchema,
  preservesRecoveryKeys,
} from "@veylo/shared";
import { ApiError, request } from "@veylo/api-client";
import { writeBackup, readBackup, restoreMissing } from "./backup.client";
import { authenticate, reauthenticate, withSessionChange } from "./passkeys.client";
const set = useVault.setState;
export class VaultAccount {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  connect = async (mode: "register" | "login") => {
    await this.runtime.initializing;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    const connected = await withSessionChange(async () => {
      const session = await authenticate(mode, await db.bundle());
      if (!(await this.acceptSession(session))) {
        this.clearCloudSession();
        await request("/logout", {});
        this.runtime.lockChannel?.postMessage("session");
        throw new Error("このローカル保管庫は別のアカウントに接続されています");
      }
      set({ session, error: "" });
      this.runtime.lockChannel?.postMessage("session");
      return session;
    });
    if (!connected.approved) return;
    await this.actions().syncNow();
  };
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
          set({ session });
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
      if (verified) {
        if (JSON.stringify(await this.pendingKeys()) !== JSON.stringify(verified))
          throw new Error("別のタブで鍵が更新されました。もう一度解除してください");
        await this.validateRemoteBundle(bundle, verified.version, await db.bundle());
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
    if (!preservesRecoveryKeys(local, bundle))
      throw new Error("これまでの復旧キーで開ける鍵が同期データにありません");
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
      set({ pendingKeys: undefined });
      return;
    }
    if (useVault.getState().phase === "open") await this.actions().lockVault();
    if (useVault.getState().session === session) set({ pendingKeys: pending, phase: "locked" });
  };
  checkApproval = async () => {
    const session = await this.refreshSession();
    if (session?.approved) await this.actions().syncNow();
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
        if (!(await db.bundle()) && !(await this.pendingKeys())) await db.meta.delete("userId");
      });
    });
  };
  clearCloudSession = () => {
    this.runtime.socket?.close();
    this.runtime.socket = undefined;
    set({ session: null, syncStatus: "この端末に保存" });
  };
}
