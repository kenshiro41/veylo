import type * as PageCrdt from "./page-crdt.client";
import { type PageSocket } from "./page-socket.client";
import { type Item } from "@veylo/core";
import { type Unlocked } from "@veylo/crypto";
import { type KeyBundle, type SyncEvent, type Workspace } from "@veylo/shared";
import { create } from "zustand";
import { LocalStore } from "@veylo/storage";
import { type PageDocument } from "./page-crdt.client";
interface State {
  phase: "loading" | "setup" | "locked" | "open";
  bundle?: KeyBundle;
  items: Item[];
  selected: string | null;
  pending: number;
  unsaved: number;
  saveFailed: boolean;
  conflicts: number;
  syncStatus: string;
  cloud: boolean;
  approved: boolean;
  deviceId?: string;
  error: string;
  workspaces: (Workspace & { name: string })[];
  workspaceId: string | null;
}
export const db = new LocalStore();
export const useVault = create<State>(() => ({
  phase: "loading",
  items: [],
  selected: null,
  pending: 0,
  unsaved: 0,
  saveFailed: false,
  conflicts: 0,
  syncStatus: "この端末に保存",
  cloud: false,
  approved: false,
  error: "",
  workspaces: [],
  workspaceId: null,
}));
export class VaultRuntime {
  keys: Unlocked = new Map();
  generation = 0;
  lockGeneration = 0;
  attachmentUrls = new Set<string>();
  lockChannel =
    typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
      ? new BroadcastChannel("veylo-vault")
      : undefined;
  writes = Promise.resolve();
  syncAgain = false;
  syncDone: Promise<void> | undefined;
  initializing: Promise<void> | undefined;
  changingWorkspace = false;
  crdt?: typeof PageCrdt;
  pageDocuments = new Map<string, PageDocument>();
  socket: PageSocket | undefined;
  realtimeEvents: SyncEvent[] = [];
  dirtyPages = new Map<string, number>();
  editSequence = 0;
  releaseEditorLock: (() => void) | undefined;
}
