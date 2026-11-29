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
export type PanelReturn = "workspace-navigation";
export type OpenPanel = (panel: Panel, returnTo?: PanelReturn) => void;
