import { create } from "zustand";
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
import { LocalStore } from "@veylo/storage";

export type ApprovalCheckOutcome = "confirmed" | "pending" | "expired" | "stale";

export interface SealedVak {
  key: CryptoKey;
  envelope: Envelope;
  keyVersion: number;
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
  deviceFingerprint?: string;
  approvalNotice?: string;
  approvalRequest?: ApprovalRequest;
  revocationRotation?: { userId: string; deviceId: string; notesKeyVersion?: number };
  error: string;
  workspaces: (Workspace & { name: string })[];
  workspaceId: string | null;
}

export const db = new LocalStore();
export const useVault = create<VaultState>(() => ({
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
  error: "",
  workspaces: [],
  workspaceId: null,
}));

export function isWorkspaceReadOnly(state: Pick<VaultState, "workspaceId" | "workspaces">) {
  return state.workspaces.some(
    (workspace) => workspace.id === state.workspaceId && workspace.role === "viewer",
  );
}

export function assertWorkspaceWritable() {
  if (isWorkspaceReadOnly(useVault.getState())) throw new Error("このワークスペースは閲覧のみです");
}

export class VaultRuntime {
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
}
