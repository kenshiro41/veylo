import type { RefObject } from "react";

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
