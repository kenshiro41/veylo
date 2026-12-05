import type { RefObject } from "react";
import type { VaultState } from "@/application/vault-state.client";
import type { Item } from "@veylo/core";

export type Panel =
  | "settings"
  | "workspaces"
  | "devices"
  | "rotation"
  | "history"
  | "conflicts"
  | "restore"
  | "delete"
  | "import"
  | null;

export type PanelFocus = RefObject<HTMLElement | null>;
export type PanelReturn = { origin: HTMLButtonElement };
export type SidebarPanel = (panel: Panel, origin: HTMLButtonElement) => void;
export type OpenPanel = (panel: Panel, returnTo?: PanelReturn) => void;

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
    ["親ページ", localItem.parentId !== remoteItem.parentId],
    ["並び順", localItem.order !== remoteItem.order],
    ["本文", JSON.stringify(localItem.blocks) !== JSON.stringify(remoteItem.blocks)],
    ["削除状態", localDeleted !== remoteDeleted],
  ];
  return checks.filter(([, changed]) => changed).map(([label]) => label);
}
