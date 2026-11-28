import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { loadDeviceTrust } from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { ApiError, api } from "@veylo/api-client";
import { type KeyResponse } from "@veylo/shared";
import {
  type LocalStore,
  accountStoreExists,
  readAccountRegistry,
  setActiveAccount,
  setPendingLogout,
} from "@veylo/storage";

function resolveStoredAccountKind(params: {
  accountId?: string;
  userId?: unknown;
  keyVersion?: unknown;
  pendingKeys?: KeyResponse;
  registry: ReturnType<typeof readAccountRegistry>;
}): "cloud" | "local" {
  const registered = params.registry.accounts.find((entry) => entry.id === params.accountId);
  const isCloud = Boolean(
    params.userId || params.keyVersion || params.pendingKeys || registered?.kind === "cloud",
  );
  return isCloud ? "cloud" : "local";
}

async function loadAccountTrustSnapshot(
  store: LocalStore,
  accountId: string | undefined,
  identity: Awaited<ReturnType<typeof loadDeviceIdentity>>,
) {
  const trust = accountId ? await loadDeviceTrust(store, accountId) : undefined;
  return {
    deviceRevoked: Boolean(identity && trust?.revoked.includes(identity.deviceId)),
    ...(identity?.fingerprint ? { deviceFingerprint: identity.fingerprint } : {}),
  };
}

export async function readStoredAccountSnapshot(
  store: LocalStore,
  loadPending: (store: LocalStore) => Promise<KeyResponse | undefined>,
  pendingLogout: boolean,
) {
  const [bundle, pendingKeys, userIdMeta, keyVersionMeta, identity] = await Promise.all([
    store.bundle(),
    loadPending(store),
    store.meta.get("userId"),
    store.meta.get("keyVersion"),
    loadDeviceIdentity(store),
  ]);
  const accountId =
    typeof userIdMeta?.value === "string" ? userIdMeta.value : (bundle?.id ?? store.accountId);
  const registry = readAccountRegistry();
  const trustSnapshot = await loadAccountTrustSnapshot(store, accountId, identity);
  const phase: "locked" | "setup" = bundle || pendingKeys ? "locked" : "setup";
  return {
    bundle,
    pendingKeys,
    accountId,
    accountKind: resolveStoredAccountKind({
      accountId,
      userId: userIdMeta?.value,
      keyVersion: keyVersionMeta?.value,
      pendingKeys,
      registry,
    }),
    ...trustSnapshot,
    pendingLogout,
    hasLocalVault: registry.accounts.some((entry) => entry.kind === "local"),
    ...(pendingLogout ? { session: null } : {}),
    phase,
  };
}

const set = useVault.setState;

export class VaultLocalAccounts {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private loadStoredVault: (store: LocalStore, pendingLogout: boolean) => Promise<void>,
    private lockVault: (keepEditor?: boolean, broadcast?: boolean) => Promise<void>,
  ) {}

  async completePendingLogout(pendingId: string, hasLocalVault: boolean) {
    if (await accountStoreExists(pendingId)) {
      const store = await this.runtime.openStore(pendingId);
      await this.loadStoredVault(store, true);
    } else {
      set({
        phase: "setup",
        pendingLogout: true,
        session: null,
        accountId: undefined,
        accountKind: undefined,
        deviceRevoked: false,
        bundle: undefined,
        pendingKeys: undefined,
        hasLocalVault,
      });
    }
    if (!navigator.onLine) {
      this.runtime.retryInitialization = true;
      return;
    }
    try {
      await api.v1.logout();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) {
        this.runtime.retryInitialization = true;
        set({
          error: "ログアウトを完了できませんでした。オンラインに戻ってから再試行してください",
        });
        return;
      }
    }
    this.runtime.serverSessionConfirmedEnded = true;
    setPendingLogout(null);
    setActiveAccount(null);
    this.runtime.closeStore();
    set({
      phase: "setup",
      bundle: undefined,
      pendingKeys: undefined,
      accountId: undefined,
      accountKind: undefined,
      deviceFingerprint: undefined,
      deviceRevoked: false,
      session: null,
      pendingLogout: false,
      hasLocalVault,
      error: "",
    });
    this.runtime.lockChannel?.postMessage({ type: "logout", accountId: pendingId });
  }

  openLocalAccount = async (accountId?: string) => {
    await this.runtime.initializing;
    const registry = readAccountRegistry();
    const target = accountId
      ? registry.accounts.find((entry) => entry.id === accountId && entry.kind === "local")
      : registry.accounts
          .filter((entry) => entry.kind === "local")
          .toSorted((a, b) => b.lastActiveAt - a.lastActiveAt)
          .at(0);
    if (!target) throw new Error("この端末の保管庫が見つかりません");
    const store = await this.runtime.openStore(target.id);
    setActiveAccount(target.id);
    await this.loadStoredVault(store, false);
  };

  closeLocalAccount = async () => {
    await this.runtime.initializing;
    if (useVault.getState().phase === "open") {
      window.dispatchEvent(new Event("veylo:flush"));
      let pendingWrites: Promise<void>;
      do {
        pendingWrites = this.runtime.writes;
        await pendingWrites.catch(() => {});
      } while (pendingWrites !== this.runtime.writes);
      if (this.runtime.dirtyPages.size > 0 || useVault.getState().saveFailed)
        throw new Error(
          "この端末に保存できていない変更があります。保存を再試行してから閉じてください",
        );
    }
    await this.lockVault(false, true);
    setActiveAccount(null);
    this.runtime.closeStore();
    const hasLocalVault = readAccountRegistry().accounts.some((entry) => entry.kind === "local");
    set({
      phase: "setup",
      bundle: undefined,
      pendingKeys: undefined,
      accountId: undefined,
      accountKind: undefined,
      deviceFingerprint: undefined,
      deviceRevoked: false,
      session: null,
      pendingLogout: false,
      hasLocalVault,
      error: "",
    });
  };
}
