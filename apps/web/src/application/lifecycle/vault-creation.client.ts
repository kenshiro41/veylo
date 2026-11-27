import * as v from "valibot";
import { registerPasskey, withSessionChange } from "@/application/account/passkeys.client";
import {
  commitDeviceIdentity,
  createSelfDeviceGrant,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type SealedVak, type VaultRuntime, useVault } from "@/application/vault-state.client";
import { createItem } from "@veylo/core";
import {
  addPasskeyWrapWithAccessKey,
  type DeviceKeyPair,
  encryptAccountDisplayName,
  setup,
  setupSyncedVault,
  type Unlocked,
} from "@veylo/crypto";
import {
  accountDisplayNameSchema,
  type Envelope,
  type KeyBundle,
  type EncryptedItem,
  type Session,
  requireValue,
} from "@veylo/shared";
import {
  type LocalStore,
  deleteAccountStore,
  readAccountRegistry,
  registerAccount,
  setPendingLogout,
} from "@veylo/storage";

const set = useVault.setState;

export class VaultCreation {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}

  createVault = (password: string) => this.createInitialVault(() => setup(password));

  createSyncedVault = async (recoveryKey: string, passkeyName?: string, displayName?: string) => {
    if (!navigator.onLine) throw new Error("同期を設定するにはインターネット接続が必要です");
    const normalizedDisplayName =
      displayName !== undefined ? v.parse(accountDisplayNameSchema, displayName) : undefined;
    await withSessionChange(() =>
      this.createInitialVault(() =>
        this.registerNewVault(recoveryKey, passkeyName, normalizedDisplayName),
      ),
    );
    this.runtime.lockChannel?.postMessage("session");
    this.actions().syncInBackground();
  };

  private async registerNewVault(
    recoveryKey: string,
    passkeyName?: string,
    accountDisplayName?: string,
  ) {
    const initial = await setupSyncedVault(recoveryKey);
    try {
      const sealedVak = await sealRuntimeVak(initial.vakBytes, 1);
      let encryptedDisplayName: Envelope | undefined;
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
          encryptedDisplayName = accountDisplayName
            ? await encryptAccountDisplayName(finalBundle, initial.keys, accountDisplayName)
            : undefined;
          return {
            bundle: finalBundle,
            recoveryPublicKey: initial.recoveryPublicKey,
            deviceGrant,
            ...(encryptedDisplayName ? { encryptedDisplayName } : {}),
          };
        },
        { passkeyName, accountDisplayName },
      );
      if (session.userId !== initial.bundle.id || !session.approved)
        throw new Error("登録したアカウントを確認できませんでした");
      return {
        ...initial,
        bundle,
        session,
        sealedVak,
        devicePair,
        deviceFingerprint: devicePair.fingerprint,
        accountDisplayName,
        encryptedDisplayName,
      };
    } catch (error) {
      initial.keys.clear();
      throw error;
    } finally {
      initial.vakBytes.fill(0);
    }
  }

  private async ensureNoExistingVault(epoch: number) {
    const existingStore = this.runtime.store;
    if (!existingStore) return;
    const existing = await existingStore.bundle();
    this.actions().assertNotLocked(epoch);
    if (existing) {
      set({ bundle: existing, phase: "locked" });
      throw new Error("保管庫は既に作成されています。マスターパスワードで解除してください");
    }
    if (
      (await existingStore.meta.get("userId")) ||
      (await this.actions().pendingKeys(existingStore))
    )
      throw new Error("端末の承認と保管庫の解除を完了してください");
  }

  private async persistCreatedVault(params: {
    store: LocalStore;
    bundle: KeyBundle;
    encrypted: EncryptedItem;
    session?: Session;
    devicePair?: DeviceKeyPair;
    encryptedDisplayName?: Envelope;
  }) {
    const { store, bundle, encrypted, session, devicePair, encryptedDisplayName } = params;
    if (devicePair) await commitDeviceIdentity(store, devicePair);
    await store.transaction(
      "rw",
      [store.meta, store.items, store.queue, store.revisions],
      async () => {
        if ((await store.meta.get("userId")) || (await this.actions().pendingKeys(store)))
          throw new Error("この端末はログイン済みです。端末の承認と保管庫の解除を完了してください");
        await store.meta.put({ key: "bundle", value: bundle });
        if (session) {
          await store.meta.put({ key: "userId", value: session.userId });
          await store.meta.put({ key: "keyVersion", value: 1 });
          if (encryptedDisplayName) {
            await store.meta.put({ key: "encryptedDisplayName", value: encryptedDisplayName });
          }
        }
        await store.save(encrypted);
      },
    );
  }

  private activateCreatedVault(params: {
    result: {
      bundle: KeyBundle;
      keys: Unlocked;
      recoveryKey: string;
      session?: Session;
      sealedVak?: SealedVak;
      deviceFingerprint?: string;
      accountDisplayName?: string;
    };
    workspaces: Awaited<ReturnType<VaultActions["workspaceState"]>>;
    welcome: ReturnType<typeof createWelcomePage>;
    page: PageDocument;
    encrypted: EncryptedItem;
  }) {
    const { result, workspaces, welcome, page, encrypted } = params;
    registerAccount(result.bundle.id, result.session ? "cloud" : "local", true);
    setPendingLogout(null);
    this.runtime.serverSessionConfirmedEnded = !result.session;
    this.runtime.keys = result.keys;
    this.runtime.sealedVak = result.sealedVak;
    this.runtime.generation++;
    page.storedRevision = encrypted.revisionId;
    this.runtime.pageDocuments.set(welcome.id, page);
    this.actions().recordLoadedVault(encrypted.vaultId, [
      { item: welcome, storedRevision: encrypted.revisionId, version: 0, deleted: false },
    ]);
    set({
      bundle: result.bundle,
      accountId: result.session?.userId ?? result.bundle.id,
      accountDisplayName: result.accountDisplayName,
      hasLocalVault: readAccountRegistry().accounts.some((entry) => entry.kind === "local"),
      pendingLogout: false,
      ...(result.session ? { session: result.session } : {}),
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
  }

  private async createInitialVault(
    prepare: () => Promise<{
      bundle: KeyBundle;
      keys: Unlocked;
      recoveryKey: string;
      session?: Session;
      sealedVak?: SealedVak;
      devicePair?: DeviceKeyPair;
      deviceFingerprint?: string;
      accountDisplayName?: string;
      encryptedDisplayName?: Envelope;
    }>,
  ) {
    const epoch = this.runtime.lockGeneration;
    await this.actions().acquireEditor(epoch);
    let createdKeys: Unlocked | undefined;
    let page: PageDocument | undefined;
    let openedNewId: string | undefined;
    try {
      await this.ensureNoExistingVault(epoch);
      const result = await prepare();
      createdKeys = result.keys;
      this.actions().assertNotLocked(epoch);
      const hadStore = Boolean(this.runtime.store);
      const store = this.runtime.store ?? (await this.runtime.openStore(result.bundle.id));
      if (!hadStore) openedNewId = result.bundle.id;
      this.runtime.crdt = await import("@/application/pages/page-crdt.client");
      const workspaces = await this.actions().workspaceState(
        result.bundle,
        result.keys,
        await this.actions().cachedWorkspaces(store),
        { store },
      );
      const welcome = createWelcomePage();
      const crdt = requireValue(this.runtime.crdt);
      page = crdt.loadPage(welcome, welcome.id);
      const vault = result.bundle.vaults[0];
      const encrypted = await encryptPage(
        requireValue(result.keys.get(vault.id)),
        { vaultId: vault.id, keyVersion: vault.keyVersion, id: welcome.id, deleted: false },
        crdt.snapshotPage(page),
      );
      this.actions().assertNotLocked(epoch);
      await this.persistCreatedVault({
        store,
        bundle: result.bundle,
        encrypted,
        session: result.session,
        devicePair: result.devicePair,
        encryptedDisplayName: result.encryptedDisplayName,
      });
      this.actions().assertNotLocked(epoch);
      return this.activateCreatedVault({ result, workspaces, welcome, page, encrypted });
    } catch (error) {
      createdKeys?.clear();
      page?.doc.destroy();
      if (openedNewId) {
        this.runtime.closeStore();
        await deleteAccountStore(openedNewId).catch(() => {});
      }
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
