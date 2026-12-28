import * as v from "valibot";
import { persistRegisteredDisplayName } from "@/application/account/account-display-name.client";
import {
  extractLocalPasskeyRecord,
  registerLocalPasskey,
  saveAccountLabel,
  saveLocalPasskeys,
} from "@/application/account/local-passkeys.client";
import {
  type RegistrationControl,
  RegistrationIncompleteError,
  registerPasskey,
  withSessionChange,
} from "@/application/account/passkeys.client";
import {
  commitDeviceIdentity,
  createSelfDeviceGrant,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import { type EditorLockLease } from "@/application/lifecycle/editor-lock.client";
import { createWelcomePage } from "@/application/lifecycle/welcome-page.client";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultCreationDependencies } from "@/application/vault-dependencies.client";
import { type SealedVak, type VaultRuntime, useVault } from "@/application/vault-state.client";
import { type VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";
import {
  addPasskeyWrapWithAccessKey,
  type DeviceKeyPair,
  encryptAccountDisplayName,
  setupVault,
  type Unlocked,
} from "@veylo/crypto";
import {
  accountDisplayNameSchema,
  type EncryptedItem,
  type Envelope,
  type KeyBundle,
  type LocalPasskeyRecord,
  type Session,
  requireValue,
} from "@veylo/shared";
import {
  type LocalStore,
  accountStoreExists,
  deleteAccountStore,
  readAccountRegistry,
  registerAccount,
  setPendingLogout,
} from "@veylo/storage";

const set = useVault.setState;

export class VaultCreation {
  constructor(
    private runtime: VaultRuntime,
    private actions: VaultCreationDependencies,
  ) {}

  createLocalVault = async (
    recoveryKey: string,
    options?: { passkeyName?: string; accountLabel?: string },
  ) => {
    await this.createInitialVault(() => this.registerNewLocalVault(recoveryKey, options));
    this.runtime.lockChannel?.postMessage("session");
  };

  createSyncedVault = async (
    recoveryKey: string,
    passkeyName?: string,
    accountDisplayName?: string,
    control?: RegistrationControl,
  ) => {
    if (!navigator.onLine) throw new Error("同期を設定するにはインターネット接続が必要です");
    const normalizedDisplayName =
      accountDisplayName !== undefined
        ? v.parse(accountDisplayNameSchema, accountDisplayName)
        : undefined;
    const progress = { registered: false };
    try {
      await withSessionChange(
        () =>
          this.createInitialVault(async () => {
            control?.signal?.throwIfAborted();
            const result = await this.registerNewVault(
              recoveryKey,
              passkeyName,
              normalizedDisplayName,
              control,
            );
            progress.registered = true;
            return result;
          }),
        control?.signal,
      );
    } catch (error) {
      if (progress.registered) throw new RegistrationIncompleteError("registered");
      throw error;
    }
    this.runtime.lockChannel?.postMessage("session");
    this.actions.sync.syncInBackground();
  };

  private async registerNewLocalVault(
    recoveryKey: string,
    options?: { passkeyName?: string; accountLabel?: string },
  ) {
    const initial = await setupVault(recoveryKey);
    try {
      const sealedVak = await sealRuntimeVak(initial.vakBytes, 1);
      const { record, key } = await registerLocalPasskey({
        vaultId: initial.bundle.id,
        passkeyName: options?.passkeyName,
        accountLabel: options?.accountLabel,
        purpose: "local-register",
      });
      const bundle = await addPasskeyWrapWithAccessKey(
        initial.bundle,
        initial.vakBytes,
        key,
        initial.keys,
      );
      return {
        ...initial,
        bundle,
        sealedVak,
        localPasskey: record,
        accountLabel: options?.accountLabel,
      };
    } catch (error) {
      initial.keys.clear();
      throw error;
    } finally {
      initial.vakBytes.fill(0);
    }
  }

  private async registerNewVault(
    recoveryKey: string,
    passkeyName?: string,
    accountLabel?: string,
    control?: RegistrationControl,
  ) {
    const initial = await setupVault(recoveryKey);
    let registered = false;
    try {
      const sealedVak = await sealRuntimeVak(initial.vakBytes, 1);
      const prfState = { enabled: false };
      let encryptedDisplayName: Envelope | undefined;
      const { session, bundle, devicePair, registration } = await registerPasskey(
        initial.bundle,
        async (credential, pair) => {
          prfState.enabled = Boolean(credential);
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
          encryptedDisplayName = accountLabel
            ? await encryptAccountDisplayName(finalBundle, initial.keys, accountLabel)
            : undefined;
          return {
            bundle: finalBundle,
            recoveryPublicKey: initial.recoveryPublicKey,
            deviceGrant,
            ...(encryptedDisplayName ? { encryptedDisplayName } : {}),
          };
        },
        passkeyName,
        { kind: "new-vault", accountDisplayName: accountLabel, ...control },
      );
      registered = true;
      if (session.userId !== initial.bundle.id || !session.approved) {
        throw new Error("登録したアカウントを確認できませんでした");
      }
      const localPasskey = prfState.enabled
        ? extractLocalPasskeyRecord(registration, passkeyName)
        : undefined;
      return {
        ...initial,
        bundle,
        session,
        sealedVak,
        devicePair,
        deviceFingerprint: devicePair.fingerprint,
        localPasskey,
        accountDisplayName: accountLabel,
        encryptedDisplayName,
      };
    } catch (error) {
      initial.keys.clear();
      if (registered) throw new RegistrationIncompleteError("registered");
      throw error;
    } finally {
      initial.vakBytes.fill(0);
    }
  }

  private async ensureNoExistingVault(epoch: number) {
    const existingStore = this.runtime.store;
    if (!existingStore) return;
    const existing = await existingStore.bundle();
    this.actions.transition.assertNotLocked(epoch);
    if (existing) {
      set({ bundle: existing, phase: "locked" });
      throw new Error("保管庫は既に作成されています。パスキーまたは復旧キーで解除してください");
    }
    if (
      (await existingStore.meta.get("userId")) ||
      (await this.actions.keys.pendingKeys(existingStore))
    ) {
      throw new Error("端末の承認と保管庫の解除を完了してください");
    }
  }

  private async persistCreatedVault(params: {
    store: LocalStore;
    bundle: KeyBundle;
    encrypted: EncryptedItem;
    session?: Session;
    devicePair?: DeviceKeyPair;
    localPasskey?: LocalPasskeyRecord;
    accountLabel?: string;
  }) {
    const { store, bundle, encrypted, session, devicePair, localPasskey, accountLabel } = params;
    if (devicePair) await commitDeviceIdentity(store, devicePair);
    await store.transaction(
      "rw",
      [store.meta, store.items, store.queue, store.revisions],
      async () => {
        if ((await store.meta.get("userId")) || (await this.actions.keys.pendingKeys(store))) {
          throw new Error("この端末はログイン済みです。端末の承認と保管庫の解除を完了してください");
        }
        await store.meta.put({ key: "bundle", value: bundle });
        if (localPasskey) await saveLocalPasskeys(store, [localPasskey]);
        if (!session && accountLabel) await saveAccountLabel(store, accountLabel);
        if (session) {
          await store.meta.put({ key: "userId", value: session.userId });
          await store.meta.put({ key: "keyVersion", value: 1 });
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
    workspaces: Awaited<ReturnType<VaultWorkspaces["workspaceState"]>>;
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
    this.actions.reading.recordLoadedVault(encrypted.vaultId, [
      { item: welcome, storedRevision: encrypted.revisionId, version: 0, deleted: false },
    ]);
    set({
      bundle: result.bundle,
      accountId: result.session?.userId ?? result.bundle.id,
      accountDisplayName: result.accountDisplayName,
      accountKind: result.session ? "cloud" : "local",
      deviceRevoked: false,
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

  private async openCreationStore(accountId: string) {
    if (this.runtime.store) return { store: this.runtime.store };
    const existedBefore = await accountStoreExists(accountId);
    const store = await this.runtime.openStore(accountId);
    return {
      store,
      openedNewStore: store,
      createdNewDbId: existedBefore ? undefined : accountId,
    };
  }

  private async cleanupFailedCreation(
    epoch: number,
    lockLease: EditorLockLease | null,
    state: {
      createdKeys?: Unlocked;
      page?: PageDocument;
      openedNewStore?: LocalStore;
      createdNewDbId?: string;
    },
  ) {
    state.createdKeys?.clear();
    state.page?.doc.destroy();
    if (state.openedNewStore && this.runtime.store === state.openedNewStore) {
      this.runtime.closeStore();
    }
    if (state.createdNewDbId && this.actions.transition.holdsEditorLock(lockLease)) {
      await deleteAccountStore(state.createdNewDbId).catch(() => {});
    }
    if (epoch === this.runtime.lockGeneration && lockLease) {
      await this.actions.transition.releaseEditor(lockLease.owner);
    }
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
      localPasskey?: LocalPasskeyRecord;
      accountLabel?: string;
      accountDisplayName?: string;
      encryptedDisplayName?: Envelope;
    }>,
  ) {
    const epoch = this.runtime.lockGeneration;
    return this.actions.transition.runLifecycleTransition(epoch, async () => {
      const lockLease = await this.actions.transition.acquireEditor(epoch);
      const state: {
        createdKeys?: Unlocked;
        page?: PageDocument;
        openedNewStore?: LocalStore;
        createdNewDbId?: string;
      } = {};
      let enteredStorage = false;
      try {
        await this.ensureNoExistingVault(epoch);
        const result = await prepare();
        state.createdKeys = result.keys;
        this.actions.transition.assertNotLocked(epoch);
        enteredStorage = true;
        return await this.runtime.trackStorageWork(async () => {
          try {
            const target = await this.openCreationStore(result.bundle.id);
            state.openedNewStore = target.openedNewStore;
            state.createdNewDbId = target.createdNewDbId;
            this.runtime.crdt = await import("@/application/pages/page-crdt.client");
            const workspaces = await this.actions.workspaces.workspaceState(
              result.bundle,
              result.keys,
              await this.actions.workspaces.cachedWorkspaces(target.store),
              { store: target.store },
            );
            const welcome = createWelcomePage();
            const crdt = requireValue(this.runtime.crdt);
            const page = crdt.loadPage(welcome, welcome.id);
            state.page = page;
            const vault = result.bundle.vaults[0];
            const encrypted = await encryptPage(
              requireValue(result.keys.get(vault.id)),
              { vaultId: vault.id, keyVersion: vault.keyVersion, id: welcome.id, deleted: false },
              crdt.snapshotPage(page),
            );
            this.actions.transition.assertNotLocked(epoch);
            await this.persistCreatedVault({ store: target.store, encrypted, ...result });
            this.actions.transition.assertNotLocked(epoch);
            if (result.session && result.encryptedDisplayName) {
              await persistRegisteredDisplayName(target.store, result.encryptedDisplayName);
              this.actions.transition.assertNotLocked(epoch);
            }
            return this.activateCreatedVault({ result, workspaces, welcome, page, encrypted });
          } catch (error) {
            await this.cleanupFailedCreation(epoch, lockLease, state);
            throw error;
          }
        });
      } catch (error) {
        if (!enteredStorage) await this.cleanupFailedCreation(epoch, lockLease, state);
        throw error;
      }
    });
  }
}
