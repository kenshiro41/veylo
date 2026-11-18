import { type VaultRuntime, db, useVault } from "./vault-state.client";
import { type VaultActions } from "./vault-actions.client";
import { unlock, changePassword } from "@veylo/crypto";
import {
  type KeyBundle,
  requireValue,
  sessionSchema,
  keyResponseSchema,
  keyVersionSchema,
  keyBundleSchema,
} from "@veylo/shared";
import { request } from "@veylo/api-client";
import { writeBackup, readBackup, restoreMissing } from "./backup.client";
import { authenticate, reauthenticate } from "./passkeys.client";
const set = useVault.setState;
export class VaultAccount {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  connect = async (mode: "register" | "login") => {
    await this.runtime.initializing;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    const bundle = await db.bundle();
    const session = await authenticate(mode, bundle);
    const bound = (await db.meta.get("userId"))?.value;
    if ((bound && bound !== session.userId) || (bundle && bundle.id !== session.userId)) {
      await this.disconnect();
      throw new Error("このローカル保管庫は別のアカウントに接続されています");
    }
    await db.meta.put({ key: "userId", value: session.userId });
    set({ cloud: true, approved: session.approved, deviceId: session.deviceId, error: "" });
    if (!session.approved) return;
    await this.actions().syncNow();
  };
  saveKeyBundle = async (bundle: KeyBundle, version?: number) => {
    await db.transaction("rw", db.meta, async () => {
      await db.meta.put({ key: "bundle", value: bundle });
      if (version !== undefined) await db.meta.put({ key: "keyVersion", value: version });
    });
  };
  validateRemoteBundle = async (
    bundle: KeyBundle,
    version: number,
    local: KeyBundle | undefined,
  ) => {
    const storedVersion = (await db.meta.get("keyVersion"))?.value;
    const localVersion = Number(storedVersion ?? 0);
    if (version < localVersion) throw new Error("鍵バージョンの巻き戻しを検出しました");
    if (!local) return true;
    if (bundle.id !== local.id)
      throw new Error(
        "クラウドには別の保管庫があります。新しいブラウザプロファイルでログインしてください",
      );
    const changed = JSON.stringify(local) !== JSON.stringify(bundle);
    if (changed && localVersion > 0 && version === localVersion)
      throw new Error("鍵データの差し替えを検出しました");
    return changed || storedVersion !== version;
  };
  connectKeys = async () => {
    const remote = keyResponseSchema.parse(await request("/keys"));
    const local = await db.bundle();
    if (remote.bundle) {
      const updateLocal = await this.validateRemoteBundle(remote.bundle, remote.version, local);
      const memory = useVault.getState().bundle;
      const memoryChanged =
        memory && JSON.stringify(keyBundleSchema.parse(memory)) !== JSON.stringify(remote.bundle);
      if (memoryChanged && useVault.getState().phase === "open") await this.actions().lockVault();
      if (updateLocal) await this.saveKeyBundle(remote.bundle, remote.version);
      if (!local || memoryChanged || !memory) set({ bundle: remote.bundle, phase: "locked" });
    } else if (local) {
      const result = keyVersionSchema.parse(
        await request("/keys", { bundle: local, baseVersion: 0 }),
      );
      await db.meta.put({ key: "keyVersion", value: result.version });
    }
  };
  checkApproval = async () => {
    const me = sessionSchema.pick({ approved: true }).parse(await request("/me"));
    set({ approved: me.approved });
    if (me.approved) {
      await this.actions().syncNow();
    }
    return me.approved;
  };
  verifyMaster = async (password: string) => {
    const b = useVault.getState().bundle;
    if (!b) throw new Error("保管庫がありません");
    (await unlock(b, password)).clear();
  };
  requireKeyChangeCloud = async () => {
    const registered =
      (await db.meta.get("userId"))?.value || (await db.meta.get("keyVersion"))?.value;
    const { cloud, approved } = useVault.getState();
    if ((registered || cloud) && (!cloud || !approved || !navigator.onLine))
      throw new Error(
        "クラウド登録済みの保管庫の鍵変更には、端末管理でログイン・端末承認を行い、オンラインで操作してください",
      );
    return cloud;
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
  backup = async (password: string) => {
    window.dispatchEvent(new Event("veylo:flush"));
    await this.verifyMaster(password);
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
        phase: bundle ? "locked" : "setup",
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
    await request(all ? "/sessions/revoke" : "/logout", {});
    this.clearCloudSession();
  };
  clearCloudSession = () => {
    this.runtime.socket?.close();
    this.runtime.socket = undefined;
    this.runtime.realtimeEvents = [];
    set({ cloud: false, approved: false, deviceId: undefined, syncStatus: "この端末に保存" });
  };
}
