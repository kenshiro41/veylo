import { Store, type UseSelectorOptions, useSelector } from "@tanstack/react-store";
import { type PasskeyKey } from "@/application/account/passkeys.client";
import {
  ApprovalSecretOwner,
  incomingApproval,
} from "@/application/devices/approval-secret.client";
import { type ActiveOobApproval } from "@/application/devices/device-oob.client";
import { type DeviceSocket } from "@/application/devices/device-socket.client";
import { type ApprovalRequest } from "@/application/devices/device-trust.client";
import { type MentionDirectory, currentDirectory } from "@/application/pages/member-mention.client";
import type * as PageCrdt from "@/application/pages/page-crdt.client";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { PageBacklinkIndex } from "@/application/pages/page-links-model";
import { type PendingPageEdit } from "@/application/pages/page-save.client";
import { PageSearchIndex } from "@/application/pages/page-search.client";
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

export type EditorLockState =
  | { status: "idle" }
  | {
      status: "acquiring";
      epoch: number;
      owner: symbol;
      abort: AbortController;
      ready: Promise<void>;
      released: Promise<void>;
    }
  | {
      status: "held";
      epoch: number;
      owner: symbol;
      release: () => void;
      released: Promise<void>;
    }
  | {
      status: "releasing";
      released: Promise<void>;
    };

export type TransitionKeyGuard =
  | { mode: "committed"; bundle?: KeyBundle; allowPendingRotation?: boolean }
  | { mode: "pending"; bundle: KeyBundle; version: number };

export interface LifecycleTransition {
  epoch: number;
  keyGuard?: TransitionKeyGuard;
  done: Promise<void>;
  abort: AbortController;
}

export interface SealedVak {
  key: CryptoKey;
  envelope: Envelope;
  keyVersion: number;
}

export interface LoadedPage {
  item: Item;
  storedRevision: string;
  updatedAt: number;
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

export interface ProfileSyncStatus {
  state: "idle" | "syncing" | "synced" | "partial" | "offline";
  syncedCount: number;
  totalCount: number;
  failedCount: number;
}

export interface VaultState {
  mentionDirectory?: MentionDirectory;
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
  accountDisplayName?: string;
  accountAvatarUrl?: string;
  profileSyncStatus?: ProfileSyncStatus;
  accountKind?: "cloud" | "local";
  hasLocalVault: boolean;
  pendingLogout: boolean;
  deviceFingerprint?: string;
  deviceRevoked?: boolean;
  approvalNotice?: string;
  approvalRequest?: ApprovalRequest;
  revocationRotation?: { userId: string; deviceId: string; notesKeyVersion?: number };
  error: string;
  workspaces: (Workspace & { name: string })[];
  workspaceId: string | null;
}

type VaultStatePatch = Partial<VaultState> | ((state: VaultState) => Partial<VaultState>);

function initialVaultState(): VaultState {
  return {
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
  };
}

const vaultStore = new Store<VaultState>(initialVaultState());

function useVaultState<TSelected>(
  selector: (state: VaultState) => TSelected,
  options?: UseSelectorOptions<TSelected>,
): TSelected {
  return useSelector(vaultStore, selector, options);
}

export const useVault = Object.assign(useVaultState, {
  getState: (): VaultState => vaultStore.state,
  setState: (partial: VaultStatePatch): void => {
    vaultStore.setState((previous) => {
      const patch = typeof partial === "function" ? partial(previous) : partial;
      if (Object.is(patch, previous)) return previous;
      const next = { ...previous, ...patch };
      if (next.mentionDirectory && !currentDirectory(next)) next.mentionDirectory = undefined;
      return next;
    });
  },
  reset: (overrides?: Partial<VaultState>): void => {
    vaultStore.setState(() =>
      overrides ? { ...initialVaultState(), ...overrides } : initialVaultState(),
    );
  },
  subscribe: (listener: (state: VaultState) => void): (() => void) => {
    const { unsubscribe } = vaultStore.subscribe(listener);
    return unsubscribe;
  },
});

export function isWorkspaceReadOnly(state: Pick<VaultState, "workspaceId" | "workspaces">) {
  return state.workspaces.some(
    (workspace) =>
      workspace.id === state.workspaceId &&
      Boolean(workspace.role === "viewer" || workspace.keyPending),
  );
}

export function isCloudAccount(
  state: Pick<VaultState, "session" | "accountId" | "accountKind" | "bundle" | "pendingKeys">,
) {
  if (state.session || state.pendingKeys || state.accountKind === "cloud") return true;
  if (state.accountKind === "local") return false;
  if (!state.accountId) return false;
  if (!state.bundle) return true;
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
    deadline: number;
    approvalStarted?: boolean;
    timer: ReturnType<typeof setTimeout>;
  };
  generation = 0;
  lockGeneration = 0;
  sessionGeneration = 0;
  attachmentUrls = new Set<string>();
  releaseAttachmentUrl = (url: string) => {
    if (this.attachmentUrls.delete(url)) URL.revokeObjectURL(url);
  };
  lockChannel =
    typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
      ? new BroadcastChannel("veylo-vault")
      : undefined;
  private writeChain = Promise.resolve();
  private writesSettled = true;
  pendingPageSave: Promise<void> | undefined;
  private activeStorageWork = 0;
  private storageWorkDone = Promise.resolve();
  syncAgain = false;
  syncDone: Promise<void> | undefined;
  initializing: Promise<void> | undefined;
  locking?: Promise<void>;
  transition?: LifecycleTransition;
  retryInitialization = false;
  changingWorkspace = false;
  crdt?: typeof PageCrdt;
  pageDocuments = new Map<string, PageDocument>();
  pendingPageEdits = new Map<string, PendingPageEdit>();
  loadedVaultId: string | null = null;
  loadedGeneration = -1;
  loadedAccountGeneration = -1;
  loadedPages = new Map<string, LoadedPage>();
  loadedNavigation = new Map<string, LoadedNavigation>();
  displayedItems = new Map<string, Item>();
  pageSearchIndex = new PageSearchIndex();
  pageBacklinkIndex = new PageBacklinkIndex();
  socket: VaultSocket | undefined;
  stopWatching?: () => void;
  deviceSocket: DeviceSocket | undefined;
  stopWatchingDevices?: () => void;
  readonly oobApprovalOwner = new ApprovalSecretOwner<ActiveOobApproval>();
  approvalCheck?: { epoch: number; promise: Promise<ApprovalCheckOutcome> };
  revokingLock?: Promise<void>;
  ignoringDeviceExpiry = false;
  selfRevokedPending = false;
  dirtyPages = new Map<string, number>();
  editSequence = 0;
  editorLock: EditorLockState = { status: "idle" };

  get writes(): Promise<void> {
    return this.writeChain;
  }

  set writes(next: Promise<void>) {
    this.writeChain = next;
    this.writesSettled = false;
    next
      .finally(() => {
        if (this.pendingPageSave === next) this.pendingPageSave = undefined;
        if (this.writeChain === next) this.writesSettled = true;
      })
      .catch(() => {});
  }

  get hasPendingWrites(): boolean {
    return !this.writesSettled || this.activeStorageWork > 0;
  }

  trackStorageWork<T>(work: () => Promise<T>): Promise<T> {
    this.activeStorageWork++;
    const task = work();
    const settled = (async () => {
      try {
        await task;
      } catch {}
    })();
    const previous = this.storageWorkDone;
    this.storageWorkDone = (async () => {
      await Promise.all([previous, settled]);
    })();
    return task.finally(() => {
      this.activeStorageWork--;
    });
  }

  flushWrites = async (): Promise<void> => {
    window.dispatchEvent(new Event("veylo:flush"));
    let pendingWrites: Promise<void>;
    do {
      pendingWrites = this.writeChain;
      await pendingWrites;
      if (this.dirtyPages.size) window.dispatchEvent(new Event("veylo:flush"));
    } while (pendingWrites !== this.writeChain);
  };

  drainStorageWork = async (): Promise<void> => {
    while (this.hasPendingWrites) {
      const pendingWrites = this.writeChain;
      const pendingStorage = this.storageWorkDone;
      await Promise.all([pendingWrites.catch(() => {}), pendingStorage.catch(() => {})]);
      // Input can arrive while a lock or access change is waiting for an earlier write.
      if (this.dirtyPages.size) window.dispatchEvent(new Event("veylo:flush"));
      if (pendingWrites === this.writeChain && pendingStorage === this.storageWorkDone) break;
    }
  };

  requireStore(expectedAccountId?: string): LocalStore {
    if (!this.store) throw new Error("保管庫が開かれていません");
    if (expectedAccountId && this.store.accountId && this.store.accountId !== expectedAccountId) {
      throw new Error("保管庫のアカウントが一致しません");
    }
    return this.store;
  }

  async openStore(accountId: string): Promise<LocalStore> {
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
  }

  get oobApproval() {
    return this.oobApprovalOwner.current();
  }

  clearOobApproval() {
    this.oobApprovalOwner.clear();
  }

  setOobApproval(active: ActiveOobApproval) {
    this.oobApprovalOwner.publish(active);
  }

  advanceLockGeneration() {
    this.lockGeneration++;
    this.clearOobApproval();
    incomingApproval.clear();
  }

  closeStore = (): void => {
    this.clearOobApproval();
    this.pageSearchIndex.clear();
    this.pageBacklinkIndex.clear();
    this.pendingPageEdits.clear();
    this.accountGeneration++;
    this.store?.close();
    this.store = null;
    this.accountId = null;
  };
}
