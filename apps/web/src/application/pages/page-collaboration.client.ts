import { Store, useSelector } from "@tanstack/react-store";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  modifyAwarenessUpdate,
  removeAwarenessStates,
} from "y-protocols/awareness";
import * as Y from "yjs";
import { currentDirectory, mentionWorkspace } from "@/application/pages/member-mention.client";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import type { VaultSocket } from "@/application/sync/page-socket.client";
import { type VaultRuntime, type VaultState, useVault } from "@/application/vault-state.client";
import { decryptPageAwareness, encryptPageAwareness } from "@veylo/crypto";
import { type AwarenessMessage, isRecord } from "@veylo/shared";

export const COLLABORATOR_COLORS = [
  "#1d4ed8",
  "#b91c1c",
  "#047857",
  "#b45309",
  "#6d28d9",
  "#be185d",
  "#0e7490",
  "#4338ca",
] as const;

export interface PageCollaborator {
  userId: string;
  displayName: string;
  color: string;
  isSelf: boolean;
  avatarUrl?: string;
}

type PresenceSnapshot = {
  pageId: string | null;
  collaborators: PageCollaborator[];
  hasRemotePeers: boolean;
};

export type CollaborationRuntime = Pick<VaultRuntime, "keys" | "loadedVaultId"> & {
  socket?: Pick<VaultSocket, "ready" | "sendAwareness">;
};

type ActiveCollaboration = {
  page: PageDocument;
  awareness: Awareness;
  clientOwners: Map<number, string>;
  timer?: ReturnType<typeof setTimeout>;
  broadcastNow: (requestState: boolean) => void;
  cleanup: (sendLeave: boolean) => void;
};

const EMPTY_PRESENCE = { collaborators: [] as PageCollaborator[], hasRemotePeers: false };
const EMPTY_STORE_STATE: PresenceSnapshot = { pageId: null, ...EMPTY_PRESENCE };

const THROTTLE_MS = 250;
const MAX_CURSOR_JSON_LENGTH = 2048;
const MAX_NAME_LENGTH = 64;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/u;
const CONTROL_CHAR_PATTERN = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

export function pickCollaboratorColor(seed: string): string {
  let hash = 0;
  for (let index = 0; index < seed.length; index++) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return COLLABORATOR_COLORS[hash % COLLABORATOR_COLORS.length];
}

function sanitizeCollaboratorName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(CONTROL_CHAR_PATTERN, "").trim().slice(0, MAX_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : undefined;
}

function safeColor(raw: unknown, seed: string): string {
  return typeof raw === "string" && HEX_COLOR_PATTERN.test(raw) ? raw : pickCollaboratorColor(seed);
}

function isValidCursorState(cursor: unknown): boolean {
  if (!isRecord(cursor) || !("anchor" in cursor) || !("head" in cursor)) return false;
  try {
    return JSON.stringify(cursor).length <= MAX_CURSOR_JSON_LENGTH;
  } catch {
    return false;
  }
}

function localUserField(state: VaultState): { userId?: string; name: string; color: string } {
  const userId = state.session?.userId ?? state.accountId;
  const name = sanitizeCollaboratorName(state.accountDisplayName) ?? "メンバー";
  return {
    ...(userId ? { userId } : {}),
    name,
    color: pickCollaboratorColor(userId ?? "local"),
  };
}

function setLocalUser(awareness: Awareness, user: ReturnType<typeof localUserField>): void {
  if (awareness.getLocalState() === null) awareness.setLocalState({ user });
  else awareness.setLocalStateField("user", user);
}

function extractRemoteClientId(
  localClientId: number,
  sanitizedUpdate: Uint8Array,
): number | undefined {
  const scratchDoc = new Y.Doc();
  scratchDoc.clientID = localClientId;
  const scratch = new Awareness(scratchDoc);
  try {
    applyAwarenessUpdate(scratch, sanitizedUpdate, "inspect");
    const remoteIds = [...scratch.meta.keys()].filter((id) => id !== scratch.clientID);
    return remoteIds.length === 1 ? remoteIds[0] : undefined;
  } finally {
    scratch.destroy();
    scratchDoc.destroy();
  }
}

function sanitizeIncomingUpdate(
  rawUpdate: Uint8Array,
  senderId: string,
  displayNameFromDirectory: string | undefined,
): { sanitized: Uint8Array; isRemoval: boolean } | undefined {
  let entryCount = 0;
  let isRemoval = false;
  try {
    const sanitized = modifyAwarenessUpdate(rawUpdate, (rawState: unknown) => {
      entryCount++;
      if (rawState === null) {
        isRemoval = true;
        return null;
      }
      if (!isRecord(rawState)) throw new Error("invalid awareness state");
      const rawUser = isRecord(rawState.user) ? rawState.user : undefined;
      const name =
        displayNameFromDirectory ?? sanitizeCollaboratorName(rawUser?.name) ?? "メンバー";
      const color = safeColor(rawUser?.color, senderId);
      const cursor = isValidCursorState(rawState.cursor) ? rawState.cursor : undefined;
      return {
        user: { userId: senderId, name, color },
        ...(cursor ? { cursor } : {}),
      };
    });
    if (entryCount !== 1) return undefined;
    return { sanitized, isRemoval };
  } catch {
    return undefined;
  }
}

function collectCollaborators(
  awareness: Awareness,
  state: VaultState,
): { collaborators: PageCollaborator[]; hasRemotePeers: boolean } {
  const states: ReadonlyMap<number, unknown> = awareness.getStates();
  const directory = currentDirectory(state);
  const selfUserId = state.session?.userId ?? state.accountId ?? "self";
  const selfColor = pickCollaboratorColor(selfUserId);
  const selfDisplayName = sanitizeCollaboratorName(state.accountDisplayName) ?? "自分";
  const byUserId = new Map<string, PageCollaborator>();
  byUserId.set(selfUserId, {
    userId: selfUserId,
    displayName: selfDisplayName,
    color: selfColor,
    isSelf: true,
    ...(state.accountAvatarUrl ? { avatarUrl: state.accountAvatarUrl } : {}),
  });
  let remoteClientCount = 0;
  for (const [clientId, rawState] of states.entries()) {
    if (clientId === awareness.clientID || !isRecord(rawState)) continue;
    remoteClientCount++;
    const rawUser = isRecord(rawState.user) ? rawState.user : undefined;
    const peerUserId =
      typeof rawUser?.userId === "string" && rawUser.userId.length > 0
        ? rawUser.userId
        : `client:${clientId}`;
    if (byUserId.has(peerUserId)) continue;
    const member = directory?.members.get(peerUserId);
    const displayName =
      member?.displayName ?? sanitizeCollaboratorName(rawUser?.name) ?? "メンバー";
    byUserId.set(peerUserId, {
      userId: peerUserId,
      displayName,
      color: safeColor(rawUser?.color, peerUserId),
      isSelf: false,
      ...(member?.avatarUrl ? { avatarUrl: member.avatarUrl } : {}),
    });
  }
  return { collaborators: [...byUserId.values()], hasRemotePeers: remoteClientCount > 0 };
}

function sameCollaborators(a: PageCollaborator[], b: PageCollaborator[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((entry, index) => {
    const other = b.at(index);
    return (
      other !== undefined &&
      entry.userId === other.userId &&
      entry.displayName === other.displayName &&
      entry.color === other.color &&
      entry.isSelf === other.isSelf &&
      entry.avatarUrl === other.avatarUrl
    );
  });
}

function hasLocalIdentityChanged(prev: VaultState, next: VaultState): boolean {
  return (
    prev.accountDisplayName !== next.accountDisplayName ||
    prev.accountAvatarUrl !== next.accountAvatarUrl ||
    prev.mentionDirectory !== next.mentionDirectory ||
    prev.session?.userId !== next.session?.userId ||
    prev.accountId !== next.accountId
  );
}

function createPresenceHook(store: Store<PresenceSnapshot>) {
  return function usePagePresence(pageId: string): {
    collaborators: PageCollaborator[];
    hasRemotePeers: boolean;
  } {
    return useSelector(store, (snapshot) =>
      snapshot.pageId === pageId ? snapshot : EMPTY_PRESENCE,
    );
  };
}

export class PageCollaboration {
  private awarenessByDoc = new WeakMap<Y.Doc, Awareness>();
  private active?: ActiveCollaboration;
  private store = new Store<PresenceSnapshot>(EMPTY_STORE_STATE);
  usePresence = createPresenceHook(this.store);

  constructor(private runtime: CollaborationRuntime) {}

  getAwareness = (page: PageDocument): Awareness => {
    const existing = this.awarenessByDoc.get(page.doc);
    if (existing) return existing;
    const awareness = new Awareness(page.doc);
    setLocalUser(awareness, localUserField(useVault.getState()));
    this.awarenessByDoc.set(page.doc, awareness);
    return awareness;
  };

  private refreshPresence = (): void => {
    const active = this.active;
    if (!active) {
      if (this.store.state !== EMPTY_STORE_STATE) this.store.setState(() => EMPTY_STORE_STATE);
      return;
    }
    const next = collectCollaborators(active.awareness, useVault.getState());
    const current = this.store.state;
    if (
      current.pageId === active.page.id &&
      current.hasRemotePeers === next.hasRemotePeers &&
      sameCollaborators(current.collaborators, next.collaborators)
    ) {
      return;
    }
    this.store.setState(() => ({
      pageId: active.page.id,
      collaborators: next.collaborators,
      hasRemotePeers: next.hasRemotePeers,
    }));
  };

  private sendEncryptedUpdate = (
    pageId: string,
    update: Uint8Array,
    requestState: boolean,
  ): void => {
    const state = useVault.getState();
    const workspace = mentionWorkspace(state);
    if (
      !workspace ||
      !state.session ||
      this.runtime.loadedVaultId !== workspace.id ||
      !this.runtime.socket?.ready
    ) {
      return;
    }
    const keyVersion = workspace.keyVersion ?? 1;
    const socket = this.runtime.socket;
    encryptPageAwareness(
      this.runtime.keys,
      {
        vaultId: workspace.id,
        pageId,
        senderId: state.session.userId,
        keyVersion,
      },
      { update, requestState },
    )
      .then((envelope) => {
        if (this.runtime.socket !== socket || !socket.ready) return;
        socket.sendAwareness({ type: "awareness", pageId, keyVersion, envelope });
        return;
      })
      .catch(() => {});
  };

  activatePage = (page: PageDocument): (() => void) => {
    this.active?.cleanup(true);
    const awareness = this.getAwareness(page);
    setLocalUser(awareness, localUserField(useVault.getState()));
    let previousVault = useVault.getState();
    const broadcastNow = (requestState: boolean) => {
      if (this.active !== entry || page.doc.isDestroyed) return;
      const update = encodeAwarenessUpdate(awareness, [awareness.clientID]);
      this.sendEncryptedUpdate(page.id, update, requestState);
    };
    const scheduleBroadcast = () => {
      if (entry.timer !== undefined) return;
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        broadcastNow(false);
      }, THROTTLE_MS);
    };
    const onUpdate = (_change: unknown, origin: unknown) => {
      if (origin !== "remote" && origin !== "leave") scheduleBroadcast();
    };
    const onChange = () => this.refreshPresence();
    const unsubscribeVault = useVault.subscribe((next) => {
      const changed = hasLocalIdentityChanged(previousVault, next);
      previousVault = next;
      if (!changed || this.active !== entry) return;
      setLocalUser(awareness, localUserField(next));
      this.refreshPresence();
    });
    const sendLeave = () => {
      if (page.doc.isDestroyed) return;
      removeAwarenessStates(awareness, [awareness.clientID], "leave");
      const update = encodeAwarenessUpdate(awareness, [awareness.clientID]);
      this.sendEncryptedUpdate(page.id, update, false);
    };
    const onPageHide = () => sendLeave();
    const cleanup = (withLeave: boolean) => {
      if (this.active !== entry) return;
      this.active = undefined;
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.timer = undefined;
      awareness.off("update", onUpdate);
      awareness.off("change", onChange);
      unsubscribeVault();
      if (typeof window !== "undefined") window.removeEventListener("pagehide", onPageHide);
      if (!page.doc.isDestroyed) {
        const remoteIds = [...awareness.getStates().keys()].filter(
          (id) => id !== awareness.clientID,
        );
        if (remoteIds.length > 0) removeAwarenessStates(awareness, remoteIds, "remote");
      }
      if (withLeave) sendLeave();
      this.refreshPresence();
    };
    const entry: ActiveCollaboration = {
      page,
      awareness,
      clientOwners: new Map(),
      broadcastNow,
      cleanup,
    };
    this.active = entry;
    awareness.on("update", onUpdate);
    awareness.on("change", onChange);
    if (typeof window !== "undefined") window.addEventListener("pagehide", onPageHide);
    if (this.runtime.socket?.ready) broadcastNow(true);
    this.refreshPresence();
    return () => cleanup(true);
  };

  handleSubscribed = (pageId: string | null): void => {
    if (pageId && this.active?.page.id === pageId) this.active.broadcastNow(true);
  };

  receiveAwareness = async (message: AwarenessMessage): Promise<void> => {
    const active = this.active;
    if (!active || active.page.id !== message.pageId) return;
    const state = useVault.getState();
    const workspace = mentionWorkspace(state);
    if (!workspace || this.runtime.loadedVaultId !== workspace.id) return;
    const expectedKeyVersion = workspace.keyVersion ?? 1;
    let decrypted: { update: Uint8Array; requestState: boolean };
    try {
      decrypted = await decryptPageAwareness(
        this.runtime.keys,
        {
          vaultId: workspace.id,
          pageId: message.pageId,
          senderId: message.senderId,
          keyVersion: message.keyVersion,
          expectedKeyVersion,
        },
        message.envelope,
      );
    } catch {
      return;
    }
    if (this.active !== active || active.page.doc.isDestroyed) return;
    const directory = currentDirectory(useVault.getState());
    const result = sanitizeIncomingUpdate(
      decrypted.update,
      message.senderId,
      directory?.members.get(message.senderId)?.displayName,
    );
    if (!result) return;
    const remoteClientId = extractRemoteClientId(active.awareness.clientID, result.sanitized);
    if (remoteClientId === undefined) return;
    const owner = active.clientOwners.get(remoteClientId);
    if (owner && owner !== message.senderId) return;
    if (result.isRemoval) active.clientOwners.delete(remoteClientId);
    else active.clientOwners.set(remoteClientId, message.senderId);
    applyAwarenessUpdate(active.awareness, result.sanitized, "remote");
    this.refreshPresence();
    if (decrypted.requestState && !result.isRemoval) active.broadcastNow(false);
  };

  clear = (): void => {
    this.active?.cleanup(false);
    if (this.store.state !== EMPTY_STORE_STATE) this.store.setState(() => EMPTY_STORE_STATE);
  };
}
