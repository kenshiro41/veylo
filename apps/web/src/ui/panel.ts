import type { RefObject } from "react";
import type { VaultState } from "@/application/vault-state.client";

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
