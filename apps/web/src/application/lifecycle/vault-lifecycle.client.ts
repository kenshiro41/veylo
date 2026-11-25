import { type SealedVak, type VaultRuntime, db, useVault } from "../vault-state.client";
import { type VaultActions } from "../vault-actions.client";
import { type PageDocument } from "../pages/page-crdt.client";
import {
  addPasskeyWrapWithAccessKey,
  decryptAttachment,
  decryptItem,
  itemKey,
  rotateVault,
  rotateVaultWithNewAccessKey,
  setup,
  setupSyncedVault,
  type Unlocked,
  unlock,
  unlockWithAccessKey,
  unwrapAccessKeyWithPasskey,
  unwrapAccessKeyWithRecovery,
  workspaceKeyBytes,
} from "@veylo/crypto";
import { encryptPage } from "../sync/vault-stream.client";
import {
  type EncryptedItem,
  type KeyBundle,
  type Session,
  type Workspace,
  requireValue,
} from "@veylo/shared";
import { createItem, itemSchema } from "@veylo/core";
import { ApiError, api } from "@veylo/api-client";
import {
  createGrantsForDevices,
  createSelfDeviceGrant,
  loadDeviceIdentity,
  openRuntimeVak,
  sealRuntimeVak,
  storeSelfDeviceGrant,
} from "../devices/device-identity.client";
import {
  assertPasskey,
  registerPasskey,
  reauthenticate,
  withSessionChange,
  type PasskeyKey,
} from "../account/passkeys.client";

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
    await this.loadStoredVault();
    try {
      const session = await this.actions().refreshSession();
      if (session?.approved) {
        await this.actions().syncNow();
      }
    } catch (error) {
      if (!this.isOfflineOrUnauthenticated(error)) {
        this.runtime.retryInitialization = !useVault.getState().session;
        this.actions().report(error);
        return;
      }
      if (error instanceof ApiError) {
        if (useVault.getState().session) this.actions().clearCloudSession();
      } else this.runtime.retryInitialization = !useVault.getState().session;
    }
  };

  private async loadStoredVault() {
    const [bundle, pendingKeys, userIdMeta, identity] = await Promise.all([
      db.bundle(),
      this.actions().pendingKeys(),
      db.meta.get("userId"),
      loadDeviceIdentity(),
    ]);
    const accountId = userIdMeta?.value;
    if (useVault.getState().phase === "open") return;
    set({
      bundle,
      pendingKeys,
      accountId: typeof accountId === "string" ? accountId : undefined,
      ...(identity?.fingerprint ? { deviceFingerprint: identity.fingerprint } : {}),
      phase: bundle || pendingKeys ? "locked" : "setup",
    });
  }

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
      this.runtime.crdt = await import("../pages/page-crdt.client");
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

  openVault = async (password: string, recovery = false, localOnly = false) => {
    await this.openBundle(async (bundle) => {
      if (recovery && bundle.passkeyAccess) {
        const vakBytes = await unwrapAccessKeyWithRecovery(bundle, password);
        try {
          const opened = await unlockWithAccessKey(bundle, vakBytes);
          const sealedVak = await sealRuntimeVak(vakBytes, bundle.passkeyAccess.keyVersion ?? 1);
          return { opened, sealedVak };
        } finally {
          vakBytes.fill(0);
        }
      }
      return { opened: await unlock(bundle, password, recovery) };
    }, localOnly);
    if (recovery && !localOnly) await this.maybeStoreRecoverySelfGrant();
  };

  private async maybeStoreRecoverySelfGrant() {
    const sealed = this.runtime.sealedVak;
    const session = useVault.getState().session;
    if (!sealed || !navigator.onLine || !session?.approved || session.hasGrant) return;
    const identity = await loadDeviceIdentity();
    if (!identity || identity.deviceId !== session.deviceId) return;
    const vakBytes = await openRuntimeVak(sealed);
    try {
      await storeSelfDeviceGrant(identity, session.userId, vakBytes, sealed.keyVersion);
      await this.actions().refreshSession();
      this.runtime.lockChannel?.postMessage("session");
    } catch {
      // Keep the unlocked vault usable; subsequent unlock retries self-grant persistence.
    } finally {
      vakBytes.fill(0);
    }
  }

  openWithPasskey = (credential: PasskeyKey) =>
    this.openBundle(async (bundle) => {
      const vakBytes = await unwrapAccessKeyWithPasskey(bundle, credential);
      try {
        const opened = await unlockWithAccessKey(bundle, vakBytes);
        const sealedVak = await sealRuntimeVak(vakBytes, bundle.passkeyAccess?.keyVersion ?? 1);
        return { opened, sealedVak };
      } finally {
        vakBytes.fill(0);
      }
    });

  openWithAccessKey = (vakBytes: Uint8Array, epoch?: number) =>
    this.openBundle(
      async (bundle) => ({
        opened: await unlockWithAccessKey(bundle, vakBytes),
        sealedVak: await sealRuntimeVak(vakBytes, bundle.passkeyAccess?.keyVersion ?? 1),
      }),
      false,
      epoch,
    );

  private async openBundle(
    open: (bundle: KeyBundle) => Promise<{ opened: Unlocked; sealedVak?: SealedVak }>,
    localOnly = false,
    epoch = this.runtime.lockGeneration,
  ) {
    this.actions().assertNotLocked(epoch);
    const remote = await this.actions().pendingKeys();
    this.actions().assertNotLocked(epoch);
    if (localOnly && remote?.bundle.passkeyAccess)
      throw new Error("パスキーまたは復旧キーで開いてください");
    const pending = localOnly ? undefined : remote;
    const bundle = pending?.bundle ?? (await db.bundle());
    this.actions().assertNotLocked(epoch);
    if (!bundle) return;
    const { opened, sealedVak } = await open(bundle);
    await this.activateVault(bundle, opened, { pending, epoch, localOnly, sealedVak });
  }

  private async activateVault(
    bundle: KeyBundle,
    opened: Unlocked,
    {
      pending,
      epoch,
      localOnly,
      sealedVak,
    }: {
      pending: Awaited<ReturnType<VaultActions["pendingKeys"]>>;
      epoch: number;
      localOnly: boolean;
      sealedVak?: SealedVak;
    },
  ) {
    try {
      await this.actions().acquireEditor(epoch);
      this.runtime.crdt = await import("../pages/page-crdt.client");
      if (pending) {
        await verifyLocalKeys(bundle, opened, await this.actions().cachedWorkspaces());
        this.actions().assertNotLocked(epoch);
        await this.actions().saveKeyBundle(bundle, pending.version, pending);
      }
      this.actions().assertNotLocked(epoch);
      this.actions().clearPendingPasskey();
      this.runtime.keys = opened;
      this.runtime.sealedVak = sealedVak;
      this.runtime.generation++;
      set({
        bundle,
        phase: "open",
        approvalNotice: undefined,
        error: "",
        syncStatus: localOnly ? "クラウドの鍵で解除すると同期できます" : "この端末に保存",
      });
      await this.openLocalPages(epoch);
    } catch (e) {
      opened.clear();
      this.handleActivationFailure(epoch, e);
    }
  }

  private handleActivationFailure(epoch: number, error: unknown): never {
    if (epoch !== this.runtime.lockGeneration) throw error;
    this.runtime.keys.clear();
    this.runtime.sealedVak = undefined;
    this.actions().clearPages();
    this.runtime.generation++;
    this.actions().releaseEditor();
    set({
      phase: "locked",
      items: [],
      selected: null,
      workspaces: [],
      workspaceId: null,
    });
    throw error;
  }

  private async openLocalPages(epoch: number) {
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
      this.actions().assertNotLocked(epoch);
      await db.meta.put({ key: "workspaceId", value: personalId });
      set({
        error:
          "共有ワークスペースを開けなかったため、個人ワークスペースを開きました。共有メモを開くには所有者に確認してください",
      });
    }
    this.actions().assertNotLocked(epoch);
  }

  lockVault = async (keepEditor = false, broadcast = true) => {
    this.runtime.lockGeneration++;
    this.actions().clearPendingPasskey();
    if (broadcast) this.runtime.lockChannel?.postMessage("lock");
    window.dispatchEvent(new Event("veylo:flush"));
    let pendingWrites: Promise<void>;
    do {
      pendingWrites = this.runtime.writes;
      await pendingWrites.catch(() => {});
    } while (pendingWrites !== this.runtime.writes);
    const unsaved = this.runtime.dirtyPages.size;
    this.runtime.generation++;
    this.actions().resetSyncQueue();
    this.runtime.keys.clear();
    this.runtime.sealedVak = undefined;
    this.actions().clearPages();
    if (!keepEditor) this.actions().releaseEditor();
    set({
      phase: useVault.getState().bundle || useVault.getState().pendingKeys ? "locked" : "setup",
      items: [],
      selected: null,
      conflicts: 0,
      workspaces: [],
      workspaceId: null,
      approvalNotice: undefined,
      error: unsaved
        ? "保存できていない変更がありました。ロックにより保存前の内容は破棄されました。保存済みデータを確認してください。"
        : "",
    });
    window.dispatchEvent(new Event("veylo:locked"));
  };

  private async uploadSyncedRotation(
    rotated: Awaited<ReturnType<typeof rotateVaultWithNewAccessKey>>,
  ) {
    const identity = await loadDeviceIdentity();
    const grants = identity
      ? await createGrantsForDevices({
          vakBytes: rotated.vakBytes,
          userId: rotated.bundle.id,
          approver: identity,
          targets: await api.v1.devices.list(),
          accessKeyVersion: rotated.accessKeyVersion,
        })
      : [];
    const baseVersion = Number((await db.meta.get("keyVersion"))?.value);
    const result = await api.v1.keys.update({
      bundle: rotated.bundle,
      baseVersion,
      nextAccessKeyVersion: rotated.accessKeyVersion,
      grants,
    });
    return result.version;
  }

  private async publishSyncedRotation(params: {
    bundle: KeyBundle;
    vaultId: string;
    recoveryKey: string;
    cloud: boolean;
    epoch: number;
  }) {
    const { bundle, vaultId, recoveryKey, cloud, epoch } = params;
    const prfKey = cloud ? await assertPasskey(true) : undefined;
    const rotated = await rotateVaultWithNewAccessKey(bundle, vaultId, recoveryKey, prfKey);
    let opened: Unlocked | undefined;
    try {
      opened = await unlockWithAccessKey(rotated.bundle, rotated.vakBytes);
      const sealedVak = await sealRuntimeVak(rotated.vakBytes, rotated.accessKeyVersion);
      this.actions().assertNotLocked(epoch);
      const version = cloud ? await this.uploadSyncedRotation(rotated) : undefined;
      return { next: rotated.bundle, version, opened, sealedVak };
    } catch (error) {
      opened?.clear();
      throw error;
    } finally {
      rotated.vakBytes.fill(0);
    }
  }

  private async reencryptVaultItems(
    vaultId: string,
    keyVersion: number,
    opened: Unlocked,
    epoch: number,
  ) {
    for (const row of await db.items.toArray()) {
      if (row.item.vaultId !== vaultId) continue;
      this.actions().assertNotLocked(epoch);
      const value = await decryptItem(itemKey(opened, row.item), row.item);
      itemSchema.parse(value);
      await db.save(
        await encryptPage(
          requireValue(opened.get(vaultId)),
          { vaultId, keyVersion, id: row.id, deleted: row.item.deleted },
          value,
        ),
      );
    }
  }

  rotate = async (vaultId: string, password: string, recoveryKey: string) => {
    let epoch = this.runtime.lockGeneration;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    this.actions().assertNotLocked(epoch);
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
      let next: KeyBundle;
      let version: number | undefined;
      let sealedVak: SealedVak | undefined;
      if (bundle.passkeyAccess) {
        const res = await this.publishSyncedRotation({
          bundle,
          vaultId,
          recoveryKey,
          cloud,
          epoch,
        });
        next = res.next;
        version = res.version;
        opened = res.opened;
        sealedVak = res.sealedVak;
      } else {
        next = await rotateVault(bundle, vaultId, password, recoveryKey);
        this.actions().assertNotLocked(epoch);
        if (cloud) {
          await reauthenticate();
          const baseVersion = Number((await db.meta.get("keyVersion"))?.value);
          version = (await api.v1.keys.update({ bundle: next, baseVersion })).version;
        }
        opened = await unlock(next, password, false);
      }
      this.actions().assertNotLocked(epoch);
      await this.actions().saveKeyBundle(next, version);
      const vault = requireValue(next.vaults.find((v) => v.id === vaultId));
      await this.reencryptVaultItems(vaultId, vault.keyVersion, opened, epoch);
      this.actions().assertNotLocked(epoch);
      this.runtime.keys = opened;
      this.runtime.sealedVak = sealedVak;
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
      this.runtime.sealedVak = undefined;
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

async function verifyLocalKeys(bundle: KeyBundle, keys: Unlocked, workspaces: Workspace[]) {
  const personalVaults = new Set(bundle.vaults.map((vault) => vault.id));
  const samples = new Map<string, EncryptedItem>();
  const collect = (item: EncryptedItem) => {
    const id = `${item.vaultId}:${item.keyVersion}`;
    if (personalVaults.has(item.vaultId) && !samples.has(id)) samples.set(id, item);
  };
  await db.items.each(({ item }) => collect(item));
  await db.revisions.each(({ item }) => collect(item));
  await db.queue.each(({ item }) => collect(item));
  await db.conflicts.each(({ local, remote }) => {
    collect(local);
    collect(remote);
  });
  for (const item of samples.values()) await decryptItem(itemKey(keys, item), item);
  const verified = new Set(samples.keys());
  for (const workspace of workspaces) {
    if (!workspace.access) continue;
    const id = `${workspace.access.vaultId}:${workspace.access.keyVersion}`;
    if (verified.has(id)) continue;
    (await workspaceKeyBytes(keys, bundle, workspace)).fill(0);
    verified.add(id);
  }
  await verifyAttachmentKeys(personalVaults, keys, verified);
}

async function verifyAttachmentKeys(
  personalVaults: Set<string>,
  keys: Unlocked,
  verified: Set<string>,
) {
  const samples = new Map<string, Parameters<typeof decryptAttachment>[1]>();
  await db.attachments.each(({ asset }) => {
    const id = `${asset.vaultId}:${asset.keyVersion}`;
    if (personalVaults.has(asset.vaultId) && !verified.has(id) && !samples.has(id))
      samples.set(id, asset);
  });
  for (const asset of samples.values()) (await decryptAttachment(keys, asset)).fill(0);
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
