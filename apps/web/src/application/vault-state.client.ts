import { Store, type UseSelectorOptions, useSelector } from "@tanstack/react-store";
import { type PasskeyKey } from "@/application/account/passkeys.client";
import { type DeviceSocket } from "@/application/devices/device-socket.client";
import { type ApprovalRequest } from "@/application/devices/device-trust.client";
import type * as PageCrdt from "@/application/pages/page-crdt.client";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { type VaultSocket } from "@/application/sync/page-socket.client";
import { type Item } from "@veylo/core";
import { type Unlocked } from "@veylo/crypto";
import {
  type Envelope,
  type KeyBundle,
  type KeyResponse,
  type Session,
  type Workspace,
} from "@veylo/shared";
import { type LocalStore, createAccountStore, readAccountRegistry } from "@veylo/storage";

export type ApprovalCheckOutcome = "confirmed" | "pending" | "expired" | "stale";

export interface SealedVak {
  key: CryptoKey;
  envelope: Envelope;
  keyVersion: number;
}

export interface LoadedPage {
  item: Item;
  storedRevision: string;
  version: number;
  deleted: boolean;
  localSequence?: number;
}

export interface LoadedNavigation {
  version: number;
  keyVersion: number;
  deleted: boolean;
  fingerprint: string;
  metadata: Omit<Item, "blocks">;
}

export interface VaultState {
  phase: "loading" | "setup" | "locked" | "open";
  bundle?: KeyBundle;
  pendingKeys?: KeyResponse;
  items: Item[];
  uncachedPages: Set<string>;
  selected: string | null;
  pending: number;
  unsaved: number;
  saveFailed: boolean;
  conflicts: number;
  syncStatus: string;
  session: Session | null;
  accountId?: string;
  hasLocalVault: boolean;
  pendingLogout: boolean;
  deviceFingerprint?: string;
  approvalNotice?: string;
  approvalRequest?: ApprovalRequest;
  revocationRotation?: { userId: string; deviceId: string; notesKeyVersion?: number };
  error: string;
  workspaces: (Workspace & { name: string })[];
  workspaceId: string | null;
}

type StatePatch<T> = Partial<T> | ((state: T) => Partial<T>);
type StateReplace<T> = T | ((state: T) => T);

export interface StateStore<T extends object> {
  (): T;
  <TSelected>(
    selector: (state: T) => TSelected,
    options?: UseSelectorOptions<TSelected>,
  ): TSelected;
  getState: () => T;
  getInitialState: () => T;
  setState: {
    (partial: StatePatch<T>, replace?: false): void;
    (nextState: StateReplace<T>, replace: true): void;
  };
  subscribe: (listener: (state: T, previous: T) => void) => () => void;
}

export function createStateStore<T extends object>(createInitialState: () => T): StateStore<T> {
  const store = new Store(createInitialState());

  function useStateStore(): T;
  function useStateStore<TSelected>(
    selector: (state: T) => TSelected,
    options?: UseSelectorOptions<TSelected>,
  ): TSelected;
  function useStateStore<TSelected = T>(
    selector?: (state: T) => TSelected,
    options?: UseSelectorOptions<TSelected>,
  ) {
    return useSelector(store, selector, options);
  }

  function setState(partial: StatePatch<T>, replace?: false): void;
  function setState(nextState: StateReplace<T>, replace: true): void;
  function setState(
    ...args: [partial: StatePatch<T>, replace?: false] | [nextState: StateReplace<T>, replace: true]
  ): void {
    store.setState((previous) => {
      if (args[1] === true) {
        const nextState = args[0];
        return typeof nextState === "function" ? nextState(previous) : nextState;
      }
      const partial = args[0];
      const patch = typeof partial === "function" ? partial(previous) : partial;
      if (Object.is(patch, previous)) return previous;
      return { ...previous, ...patch };
    });
  }

  const subscribe = (listener: (state: T, previous: T) => void) => {
    let previous = store.state;
    const subscription = store.subscribe((next) => {
      const prev = previous;
      previous = next;
      listener(next, prev);
    });
    return () => {
      subscription.unsubscribe();
    };
  };

  return Object.assign(useStateStore, {
    getState: () => store.state,
    getInitialState: createInitialState,
    setState,
    subscribe,
  });
}

export const useVault = createStateStore<VaultState>(() => ({
  phase: "loading",
  items: [],
  uncachedPages: new Set(),
  selected: null,
  pending: 0,
  unsaved: 0,
  saveFailed: false,
  conflicts: 0,
  syncStatus: "この端末に保存",
  session: null,
  hasLocalVault: false,
  pendingLogout: false,
  error: "",
  workspaces: [],
  workspaceId: null,
}));

export function isWorkspaceReadOnly(state: Pick<VaultState, "workspaceId" | "workspaces">) {
  return state.workspaces.some(
    (workspace) => workspace.id === state.workspaceId && workspace.role === "viewer",
  );
}

export function isCloudAccount(
  state: Pick<VaultState, "session" | "accountId" | "bundle" | "pendingKeys">,
) {
  if (state.session || state.bundle?.passkeyAccess || state.pendingKeys?.bundle.passkeyAccess)
    return true;
  if (!state.accountId) return false;
  if (!state.bundle && !state.pendingKeys) return true;
  return readAccountRegistry().accounts.some(
    (entry) => entry.id === state.accountId && entry.kind === "cloud",
  );
}

export function assertWorkspaceWritable() {
  if (isWorkspaceReadOnly(useVault.getState())) throw new Error("このワークスペースは閲覧のみです");
}

export class VaultRuntime {
  store: LocalStore | null = null;
  accountId: string | null = null;
  accountGeneration = 0;
  serverSessionConfirmedEnded = false;
  keys: Unlocked = new Map();
  sealedVak?: SealedVak;
  pendingPasskey?: {
    credential?: PasskeyKey;
    session: Session;
    epoch: number;
    timer: ReturnType<typeof setTimeout>;
  };
  generation = 0;
  lockGeneration = 0;
  sessionGeneration = 0;
  attachmentUrls = new Set<string>();
  lockChannel =
    typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
      ? new BroadcastChannel("veylo-vault")
      : undefined;
  writes = Promise.resolve();
  syncAgain = false;
  syncDone: Promise<void> | undefined;
  initializing: Promise<void> | undefined;
  retryInitialization = false;
  changingWorkspace = false;
  crdt?: typeof PageCrdt;
  pageDocuments = new Map<string, PageDocument>();
  loadedVaultId: string | null = null;
  loadedGeneration = -1;
  loadedAccountGeneration = -1;
  loadedPages = new Map<string, LoadedPage>();
  loadedNavigation = new Map<string, LoadedNavigation>();
  displayedItems = new Map<string, Item>();
  socket: VaultSocket | undefined;
  stopWatching?: () => void;
  deviceSocket: DeviceSocket | undefined;
  stopWatchingDevices?: () => void;
  approvalCheck?: { epoch: number; promise: Promise<ApprovalCheckOutcome> };
  revokingLock?: Promise<void>;
  ignoringDeviceExpiry = false;
  selfRevokedPending = false;
  dirtyPages = new Map<string, number>();
  editSequence = 0;
  releaseEditorLock: (() => void) | undefined;

  requireStore(expectedAccountId?: string): LocalStore {
    if (!this.store) throw new Error("保管庫が開かれていません");
    if (expectedAccountId && this.store.accountId && this.store.accountId !== expectedAccountId)
      throw new Error("保管庫のアカウントが一致しません");
    return this.store;
  }

  openStore = async (accountId: string): Promise<LocalStore> => {
    if (this.store && this.accountId === accountId) {
      if (!this.store.isOpen()) await this.store.open();
      return this.store;
    }
    this.closeStore();
    const epoch = this.accountGeneration;
    const store = createAccountStore(accountId);
    try {
      await store.open();
    } catch (error) {
      store.close();
      throw error;
    }
    if (epoch !== this.accountGeneration) {
      store.close();
      throw new Error("アカウントが切り替わりました");
    }
    this.store = store;
    this.accountId = accountId;
    return store;
  };

  closeStore = (): void => {
    this.accountGeneration++;
    this.store?.close();
    this.store = null;
    this.accountId = null;
  };
}
