import { type VaultRuntime, db, useVault } from "./vault-state.client";
import { type VaultActions } from "./vault-actions.client";
import { type PageDocument } from "./page-crdt.client";
import {
  type Unlocked,
  setup,
  unlock,
  encryptItem,
  decryptItem,
  itemKey,
  rotateVault,
} from "@veylo/crypto";
import { requireValue, sessionSchema, keyVersionSchema } from "@veylo/shared";
import { createItem, itemSchema } from "@veylo/core";
import { request, ApiError } from "@veylo/api-client";
import { reauthenticate } from "./passkeys.client";
const set = useVault.setState;
export class VaultLifecycle {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  initialize = () => {
    return (this.runtime.initializing ??= this.initializeVault().finally(() => {
      this.runtime.initializing = undefined;
    }));
  };
  isOfflineOrUnauthenticated = (error: unknown) => {
    return (
      error instanceof TypeError ||
      (error instanceof DOMException && error.name === "TimeoutError") ||
      (error instanceof ApiError && error.status === 401)
    );
  };
  initializeVault = async () => {
    this.runtime.retryInitialization = false;
    const bundle = await db.bundle();
    if (useVault.getState().phase !== "open") set({ bundle, phase: bundle ? "locked" : "setup" });
    try {
      const me = sessionSchema.parse(await request("/me"));
      if (bundle && bundle.id !== me.userId) throw new Error("アカウントと保管庫が一致しません");
      set({ cloud: true, approved: me.approved, deviceId: me.deviceId });
      if (me.approved) {
        await this.actions().syncNow();
      }
    } catch (error) {
      if (!this.isOfflineOrUnauthenticated(error)) {
        this.actions().report(error);
        return;
      }
      if (error instanceof ApiError) this.actions().clearCloudSession();
      else this.runtime.retryInitialization = !useVault.getState().cloud;
    }
  };
  createVault = async (password: string) => {
    const epoch = this.runtime.lockGeneration;
    await this.actions().acquireEditor(epoch);
    let createdKeys: Unlocked | undefined;
    let page: PageDocument | undefined;
    try {
      const existing = await db.bundle();
      this.actions().assertNotLocked(epoch);
      if (existing) {
        set({ bundle: existing, phase: "locked" });
        throw new Error("保管庫は既に作成されています。マスターパスワードで解除してください");
      }
      const result = await setup(password);
      createdKeys = result.keys;
      this.actions().assertNotLocked(epoch);
      this.runtime.crdt = await import("./page-crdt.client");
      const workspaces = await this.actions().workspaceState(
        result.bundle,
        result.keys,
        await this.actions().cachedWorkspaces(),
      );
      const welcome = createWelcomePage();
      page = requireValue(this.runtime.crdt).loadPage(welcome, welcome.id);
      const vault = result.bundle.vaults[0];
      const encrypted = await encryptItem(
        requireValue(result.keys.get(vault.id)),
        vault.id,
        vault.keyVersion,
        welcome.id,
        requireValue(this.runtime.crdt).snapshotPage(page),
      ); // Commit keys and initial content together before exposing an editable vault.
      this.actions().assertNotLocked(epoch);
      await db.transaction("rw", [db.meta, db.items, db.queue, db.revisions], async () => {
        await db.meta.put({ key: "bundle", value: result.bundle });
        await db.save(encrypted);
      });
      this.actions().assertNotLocked(epoch);
      this.runtime.keys = result.keys;
      this.runtime.generation++;
      this.runtime.pageDocuments.set(welcome.id, page);
      set({
        bundle: result.bundle,
        phase: "open",
        ...workspaces,
        items: [welcome],
        selected: welcome.id,
        pending: 1,
        error: "",
      });
      return result.recoveryKey;
    } catch (error) {
      createdKeys?.clear();
      page?.doc.destroy();
      if (epoch === this.runtime.lockGeneration) this.actions().releaseEditor();
      throw error;
    }
  };
  openVault = async (password: string, recovery = false) => {
    const epoch = this.runtime.lockGeneration;
    const bundle = await db.bundle();
    if (!bundle) return;
    const opened = await unlock(bundle, password, recovery);
    try {
      this.runtime.crdt = await import("./page-crdt.client");
      await this.actions().acquireEditor(epoch);
      this.actions().assertNotLocked(epoch);
      this.runtime.keys = opened;
      this.runtime.generation++;
      set({ bundle, phase: "open", error: "" });
      await this.actions().loadWorkspaces();
      this.actions().assertNotLocked(epoch);
      try {
        await this.actions().refresh();
      } catch (error) {
        this.actions().assertNotLocked(epoch);
        const personalId = requireValue(this.actions().personalVault()).id;
        if (useVault.getState().workspaceId === personalId) throw error;
        this.runtime.generation++;
        this.actions().clearPages();
        set({ workspaceId: personalId, items: [], selected: null });
        await this.actions().refresh();
        await db.meta.put({ key: "workspaceId", value: personalId });
        set({
          error:
            "共有ワークスペースを開けなかったため、個人ワークスペースに戻りました。共有メモは削除していません。所有者に確認してください",
        });
      }
      this.actions().assertNotLocked(epoch);
    } catch (e) {
      opened.clear();
      if (epoch !== this.runtime.lockGeneration) throw e;
      this.runtime.keys.clear();
      this.actions().clearPages();
      this.runtime.generation++;
      this.actions().releaseEditor();
      set({ phase: "locked", items: [], selected: null, workspaces: [], workspaceId: null });
      throw e;
    }
  };
  lockVault = async (keepEditor = false, broadcast = true) => {
    this.runtime.lockGeneration++;
    if (broadcast) this.runtime.lockChannel?.postMessage("lock");
    window.dispatchEvent(new Event("veylo:flush")); // A failed save must never prevent clearing decrypted state and releasing the editor lock.
    let pendingWrites: Promise<void>;
    do {
      pendingWrites = this.runtime.writes;
      await pendingWrites.catch(() => {});
    } while (pendingWrites !== this.runtime.writes);
    const unsaved = this.runtime.dirtyPages.size;
    this.runtime.generation++;
    this.runtime.keys.clear();
    this.actions().clearPages();
    if (!keepEditor) this.actions().releaseEditor();
    set({
      phase: useVault.getState().bundle ? "locked" : "setup",
      items: [],
      selected: null,
      workspaces: [],
      workspaceId: null,
      error: unsaved
        ? "保存できていない変更がありました。ロックにより保存前の内容は破棄されました。保存済みデータを確認してください。"
        : "",
    });
    window.dispatchEvent(new Event("veylo:locked"));
  };
  rotate = async (vaultId: string, password: string, recoveryKey: string) => {
    let epoch = this.runtime.lockGeneration;
    const bundle = requireValue(useVault.getState().bundle);
    const cloud = await this.actions().requireKeyChangeCloud();
    window.dispatchEvent(new Event("veylo:flush"));
    await this.runtime.writes;
    this.actions().assertSaved();
    this.actions().assertNotLocked(epoch);
    epoch++;
    await this.lockVault(true);
    this.actions().assertNotLocked(epoch);
    set({ phase: "loading" });
    let opened: Unlocked | undefined;
    try {
      const next = await rotateVault(bundle, vaultId, password, recoveryKey);
      this.actions().assertNotLocked(epoch);
      let version: number | undefined;
      if (cloud) {
        await reauthenticate();
        const baseVersion = Number((await db.meta.get("keyVersion"))?.value);
        const result = keyVersionSchema.parse(
          await request("/keys", { bundle: next, baseVersion }),
        );
        version = result.version;
      }
      await this.actions().saveKeyBundle(next, version);
      opened = await unlock(next, password);
      this.actions().assertNotLocked(epoch);
      const vault = requireValue(next.vaults.find((v) => v.id === vaultId));
      for (const row of await db.items.toArray())
        if (row.item.vaultId === vaultId) {
          this.actions().assertNotLocked(epoch);
          const value = await decryptItem(itemKey(opened, row.item), row.item);
          itemSchema.parse(value);
          await db.save(
            await encryptItem(
              requireValue(opened.get(vaultId)),
              vaultId,
              vault.keyVersion,
              row.id,
              value,
              row.item.deleted,
            ),
          );
        }
      this.actions().assertNotLocked(epoch);
      this.runtime.keys = opened;
      this.runtime.generation++;
      set({ bundle: next, phase: "open" });
      await this.actions().loadWorkspaces();
      await this.actions().refresh();
      await this.actions().syncNow();
      this.actions().assertNotLocked(epoch);
    } catch (error) {
      opened?.clear();
      if (epoch !== this.runtime.lockGeneration) throw error;
      this.runtime.keys.clear();
      this.actions().clearPages();
      this.runtime.generation++;
      this.actions().releaseEditor();
      set({
        bundle: await db.bundle(),
        phase: "locked",
        items: [],
        selected: null,
        workspaces: [],
        workspaceId: null,
      });
      throw error;
    }
  };
}
function createWelcomePage() {
  const welcome = createItem();
  welcome.title = "使い方";
  welcome.icon = "🌿";
  welcome.tags = ["はじめに"];
  welcome.favorite = true;
  welcome.blocks = [
    {
      type: "paragraph",
      content:
        "サイドバーの「＋」からページを作成できます。ページのタイトル、本文、タグを編集できます。",
    },
    { type: "heading", props: { level: 2 }, content: "ブロックの追加" },
    {
      type: "paragraph",
      content: "「/」を入力すると、見出し、リスト、テーブルなどのブロックを追加できます。",
    },
    { type: "checkListItem", props: { checked: true }, content: "保管庫を作成する" },
    { type: "checkListItem", props: { checked: false }, content: "ページを作成する" },
    { type: "checkListItem", props: { checked: false }, content: "復旧キーを安全な場所に保管する" },
    { type: "heading", props: { level: 2 }, content: "保存と同期" },
    {
      type: "paragraph",
      content:
        "変更は端末で暗号化して自動保存され、オフラインでも編集できます。パスキーを登録すると、承認した端末間で暗号化したメモを同期できます。",
    },
  ];
  return welcome;
}
