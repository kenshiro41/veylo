import { registerPasskey, withSessionChange } from "@/application/account/passkeys.client";
import {
  createSelfDeviceGrant,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type SealedVak, type VaultRuntime, db, useVault } from "@/application/vault-state.client";
import { createItem } from "@veylo/core";
import { addPasskeyWrapWithAccessKey, setup, setupSyncedVault, type Unlocked } from "@veylo/crypto";
import { type KeyBundle, type Session, requireValue } from "@veylo/shared";

const set = useVault.setState;

export class VaultCreation {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}

  createVault = (password: string) => this.createInitialVault(() => setup(password));

  createSyncedVault = async (recoveryKey: string, passkeyName?: string) => {
    if (!navigator.onLine) throw new Error("同期を設定するにはインターネット接続が必要です");
    await withSessionChange(() =>
      this.createInitialVault(() => this.registerNewVault(recoveryKey, passkeyName)),
    );
    this.runtime.lockChannel?.postMessage("session");
    this.actions().syncInBackground();
  };

  private async registerNewVault(recoveryKey: string, passkeyName?: string) {
    const initial = await setupSyncedVault(recoveryKey);
    try {
      const sealedVak = await sealRuntimeVak(initial.vakBytes, 1);
      const { session, bundle, devicePair } = await registerPasskey(
        initial.bundle,
        async (credential, pair) => {
          const finalBundle = credential
            ? await addPasskeyWrapWithAccessKey(
                initial.bundle,
                initial.vakBytes,
                credential,
                initial.keys,
              )
            : initial.bundle;
          const deviceGrant = await createSelfDeviceGrant(
            pair,
            initial.bundle.id,
            initial.vakBytes,
            1,
          );
          return {
            bundle: finalBundle,
            recoveryPublicKey: initial.recoveryPublicKey,
            deviceGrant,
          };
        },
        passkeyName,
      );
      if (session.userId !== initial.bundle.id || !session.approved)
        throw new Error("登録したアカウントを確認できませんでした");
      return {
        ...initial,
        bundle,
        session,
        sealedVak,
        deviceFingerprint: devicePair.fingerprint,
      };
    } catch (error) {
      initial.keys.clear();
      throw error;
    } finally {
      initial.vakBytes.fill(0);
    }
  }

  private async createInitialVault(
    prepare: () => Promise<{
      bundle: KeyBundle;
      keys: Unlocked;
      recoveryKey: string;
      session?: Session;
      sealedVak?: SealedVak;
      deviceFingerprint?: string;
    }>,
  ) {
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
      if ((await db.meta.get("userId")) || (await this.actions().pendingKeys()))
        throw new Error("端末の承認と保管庫の解除を完了してください");
      const result = await prepare();
      createdKeys = result.keys;
      this.actions().assertNotLocked(epoch);
      this.runtime.crdt = await import("@/application/pages/page-crdt.client");
      const workspaces = await this.actions().workspaceState(
        result.bundle,
        result.keys,
        await this.actions().cachedWorkspaces(),
      );
      const welcome = createWelcomePage();
      page = requireValue(this.runtime.crdt).loadPage(welcome, welcome.id);
      const vault = result.bundle.vaults[0];
      const encrypted = await encryptPage(
        requireValue(result.keys.get(vault.id)),
        { vaultId: vault.id, keyVersion: vault.keyVersion, id: welcome.id, deleted: false },
        requireValue(this.runtime.crdt).snapshotPage(page),
      );
      this.actions().assertNotLocked(epoch);
      await db.transaction("rw", [db.meta, db.items, db.queue, db.revisions], async () => {
        if ((await db.meta.get("userId")) || (await this.actions().pendingKeys()))
          throw new Error("この端末はログイン済みです。端末の承認と保管庫の解除を完了してください");
        await db.meta.put({ key: "bundle", value: result.bundle });
        if (result.session) {
          await db.meta.put({ key: "userId", value: result.session.userId });
          await db.meta.put({ key: "keyVersion", value: 1 });
        }
        await db.save(encrypted);
      });
      this.actions().assertNotLocked(epoch);
      this.runtime.keys = result.keys;
      this.runtime.sealedVak = result.sealedVak;
      this.runtime.generation++;
      this.runtime.pageDocuments.set(welcome.id, page);
      set({
        bundle: result.bundle,
        ...(result.session ? { session: result.session, accountId: result.session.userId } : {}),
        ...(result.deviceFingerprint ? { deviceFingerprint: result.deviceFingerprint } : {}),
        phase: "open",
        ...workspaces,
        items: [welcome],
        selected: welcome.id,
        pending: 1,
        approvalNotice: undefined,
        error: "",
      });
      return result.recoveryKey;
    } catch (error) {
      createdKeys?.clear();
      page?.doc.destroy();
      if (epoch === this.runtime.lockGeneration) this.actions().releaseEditor();
      throw error;
    }
  }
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
