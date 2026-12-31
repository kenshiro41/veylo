import type { RefObject } from "react";
import type { VaultState } from "@/application/vault-state.client";
import type { Item } from "@veylo/core";
import type { Session } from "@veylo/shared";

export type Panel =
  | "settings"
  | "workspaces"
  | "devices"
  | "rotation"
  | "history"
  | "conflicts"
  | "restore"
  | "offline"
  | "trash"
  | "tags"
  | "duplicate"
  | "delete"
  | "import"
  | "export-markdown"
  | "shares"
  | "share"
  | "shortcuts"
  | "quick-open"
  | null;

export type PanelFocus = RefObject<HTMLElement | null>;
export type PanelReturn = { origin: HTMLElement; targetPageId?: string };
export type SidebarPanel = (panel: Panel, origin: HTMLButtonElement, targetPageId?: string) => void;
export type OpenPanel = (panel: Panel, returnTo?: PanelReturn) => void;

export type SessionBoundary = Pick<Session, "userId" | "deviceId" | "approved">;

export function sessionInvalidated(
  previous: SessionBoundary | null,
  next: SessionBoundary | null,
): boolean {
  if (!previous) return false;
  return (
    !next ||
    next.userId !== previous.userId ||
    next.deviceId !== previous.deviceId ||
    (previous.approved && !next.approved)
  );
}

export type QuickOpenScopeBoundary = {
  accountId?: string;
  workspaceId: string | null;
  session: SessionBoundary | null;
};

type ScopeSnapshot = Pick<VaultState, "phase" | "selected"> & QuickOpenScopeBoundary;

export function quickOpenScopeChanged(
  previous: QuickOpenScopeBoundary,
  state: QuickOpenScopeBoundary,
): boolean {
  return (
    state.workspaceId !== previous.workspaceId ||
    state.accountId !== previous.accountId ||
    sessionInvalidated(previous.session, state.session)
  );
}

export function shouldResetPanel(state: ScopeSnapshot, previous: ScopeSnapshot): boolean {
  return (
    (previous.phase === "open" && state.phase !== "open") ||
    state.selected !== previous.selected ||
    quickOpenScopeChanged(previous, state)
  );
}

export function resetPanelOnChange(
  current: Panel,
  state: ScopeSnapshot,
  previous: ScopeSnapshot,
): Panel {
  if (previous.phase === "open" && state.phase !== "open") {
    return current === "restore" ? current : null;
  }
  if (
    (current === "quick-open" ||
      current === "trash" ||
      current === "tags" ||
      current === "offline" ||
      current === "duplicate" ||
      current === "delete" ||
      current === "export-markdown" ||
      current === "shares" ||
      current === "share") &&
    quickOpenScopeChanged(previous, state)
  ) {
    return null;
  }
  if (
    state.selected !== previous.selected &&
    (current === "duplicate" ||
      current === "delete" ||
      current === "history" ||
      current === "export-markdown" ||
      current === "share")
  ) {
    return null;
  }
  return current;
}

function isDisabledControl(element: HTMLElement): boolean {
  return (
    (element instanceof HTMLButtonElement ||
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLFieldSetElement) &&
    element.disabled
  );
}

function isFocusableOrigin(origin: HTMLElement): boolean {
  return (
    origin.isConnected &&
    !isDisabledControl(origin) &&
    origin.getClientRects().length > 0 &&
    getComputedStyle(origin).visibility === "visible"
  );
}

export function resolvePanelFocus(
  returnTo: PanelReturn | undefined,
  navigationFocus: RefObject<HTMLButtonElement | null>,
): PanelFocus | undefined {
  if (!returnTo) return undefined;
  const { origin } = returnTo;
  return {
    get current() {
      return isFocusableOrigin(origin) ? origin : navigationFocus.current;
    },
  };
}

export function revisionScope(state: Pick<VaultState, "accountId" | "workspaceId" | "selected">) {
  return JSON.stringify([state.accountId, state.workspaceId, state.selected]);
}

export function displayPageTitle(title: string): string {
  return title.trim() ? title : "無題のページ";
}

function sameTags(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((tag, index) => tag === right[index]);
}

export function describeConflictDifferences({
  localItem,
  remoteItem,
  localDeleted,
  remoteDeleted,
}: {
  localItem: Item;
  remoteItem: Item;
  localDeleted: boolean;
  remoteDeleted: boolean;
}): string[] {
  const checks: [string, boolean][] = [
    ["タイトル", localItem.title !== remoteItem.title],
    ["アイコン", localItem.icon !== remoteItem.icon],
    ["タグ", !sameTags(localItem.tags, remoteItem.tags)],
    ["お気に入り", localItem.favorite !== remoteItem.favorite],
    ["編集ロック", localItem.locked !== remoteItem.locked],
    ["親ページ", localItem.parentId !== remoteItem.parentId],
    ["並び順", localItem.order !== remoteItem.order],
    ["本文", JSON.stringify(localItem.blocks) !== JSON.stringify(remoteItem.blocks)],
    ["削除状態", localDeleted !== remoteDeleted],
  ];
  return checks.filter(([, changed]) => changed).map(([label]) => label);
}
