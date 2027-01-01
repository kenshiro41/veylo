import { useEffect, useRef, useState } from "react";
import { type VaultState } from "@/application/vault-state.client";
import {
  add,
  duplicatePage,
  isWorkspaceReadOnly,
  lockVault,
  matchesVaultPageSearch,
  vaultPageUpdatedAt,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { selectShareVaultId } from "@/ui/editor/share-dialog.client";
import { run } from "@/ui/hooks/use-async-action";
import { showDailyNote } from "@/ui/pages/daily-note.client";
import {
  buildQuickOpenCommands,
  isQuickOpenCommandAllowed,
  type QuickOpenCommandContext,
  type QuickOpenCommandId,
} from "@/ui/pages/quick-open-commands";
import { QuickOpenDialog, type QuickOpenFocusBehavior } from "@/ui/pages/quick-open-dialog.client";
import { type Panel, type PanelFocus } from "@/ui/panel";

const PANEL_BY_COMMAND: Partial<Record<QuickOpenCommandId, Exclude<Panel, null>>> = {
  "delete-page": "delete",
  "export-markdown": "export-markdown",
  "page-history": "history",
  "share-link": "share",
  "import-markdown": "import",
  "open-trash": "trash",
  "open-offline": "offline",
  "open-settings": "settings",
  "open-workspaces": "workspaces",
};

function deriveCommandContext(state: VaultState, dark: boolean): QuickOpenCommandContext {
  const selectedItem = state.items.find((item) => item.id === state.selected) ?? null;
  const currentWorkspace = state.workspaces.find((workspace) => workspace.id === state.workspaceId);
  const readOnly = isWorkspaceReadOnly(state);
  return {
    readOnly,
    sharedWorkspace: Boolean(currentWorkspace?.access),
    dark,
    selectedItem,
    selectedUncached: selectedItem ? state.uncachedPages.has(selectedItem.id) : false,
    canShareLink: !readOnly && Boolean(selectShareVaultId(state)),
  };
}

function focusEditorTitleIfOpen() {
  requestAnimationFrame(() => {
    if (useVault.getState().phase !== "open") return;
    document.querySelector<HTMLElement>("[data-editor-title]")?.focus();
  });
}

function executeDirectCommand({
  id,
  selectedItem,
  close,
  toggleDark,
}: {
  id: QuickOpenCommandId;
  selectedItem: QuickOpenCommandContext["selectedItem"];
  close: () => void;
  toggleDark: () => void;
}): QuickOpenFocusBehavior {
  switch (id) {
    case "daily-note":
      showDailyNote();
      close();
      return "none";
    case "new-page":
      run(() => add().then(focusEditorTitleIfOpen));
      close();
      return "editor";
    case "duplicate-page":
      if (selectedItem) run(() => duplicatePage(selectedItem.id).then(focusEditorTitleIfOpen));
      close();
      return "editor";
    case "toggle-lock-page":
      if (selectedItem) {
        if (!selectedItem.locked) window.dispatchEvent(new Event("veylo:flush"));
        run(() => updatePage(selectedItem.id, (current) => ({ locked: !current.locked })));
      }
      close();
      return "restore";
    case "toggle-favorite-page":
      if (selectedItem) {
        run(() => updatePage(selectedItem.id, (current) => ({ favorite: !current.favorite })));
      }
      close();
      return "restore";
    case "toggle-theme":
      toggleDark();
      close();
      return "restore";
    case "lock-vault":
      run(lockVault);
      close();
      return "none";
    case "delete-page":
    case "export-markdown":
    case "page-history":
    case "share-link":
    case "import-markdown":
    case "open-trash":
    case "open-offline":
    case "open-settings":
    case "open-workspaces":
      return "none";
  }
}

function useVaultQuickOpenModel({
  close,
  open,
  dark,
  toggleDark,
  finalFocus,
}: {
  close: () => void;
  open: (panel: Panel) => void;
  dark: boolean;
  toggleDark: () => void;
  finalFocus?: PanelFocus;
}) {
  const phase = useVault((state) => state.phase);
  const items = useVault((state) => state.items);
  const uncachedPages = useVault((state) => state.uncachedPages);
  const selected = useVault((state) => state.selected);
  const readOnly = useVault(isWorkspaceReadOnly);
  const sharedWorkspace = useVault((state) =>
    Boolean(state.workspaces.find((workspace) => workspace.id === state.workspaceId)?.access),
  );
  const canShareLink = useVault(
    (state) => !isWorkspaceReadOnly(state) && Boolean(selectShareVaultId(state)),
  );
  const selectedItem = items.find((item) => item.id === selected) ?? null;
  const commands = buildQuickOpenCommands({
    readOnly,
    sharedWorkspace,
    dark,
    selectedItem,
    selectedUncached: selectedItem ? uncachedPages.has(selectedItem.id) : false,
    canShareLink,
  });

  const finalFocusRef = useRef(finalFocus);
  useEffect(() => {
    finalFocusRef.current = finalFocus;
  }, [finalFocus]);
  const [openFinalFocus] = useState<PanelFocus>(() => ({
    get current() {
      return useVault.getState().phase === "open" ? (finalFocusRef.current?.current ?? null) : null;
    },
  }));

  const handleSelect = (id: string) => {
    const state = useVault.getState();
    if (state.phase !== "open" || !state.items.some((item) => item.id === id)) return;
    window.dispatchEvent(new Event("veylo:flush"));
    useVault.setState({ selected: id });
    close();
  };

  const handleExecuteCommand = (id: QuickOpenCommandId): QuickOpenFocusBehavior => {
    const state = useVault.getState();
    if (state.phase !== "open") return "none";
    const latestContext = deriveCommandContext(state, dark);
    if (!isQuickOpenCommandAllowed(id, latestContext)) return "restore";
    const nextPanel = PANEL_BY_COMMAND[id];
    if (nextPanel) {
      open(nextPanel);
      return "none";
    }
    return executeDirectCommand({
      id,
      selectedItem: latestContext.selectedItem,
      close,
      toggleDark,
    });
  };

  return {
    phase,
    items,
    uncachedPages,
    selected,
    commands,
    openFinalFocus,
    handleSelect,
    handleExecuteCommand,
  };
}

export function VaultQuickOpenDialog({
  close,
  open,
  dark,
  toggleDark,
  finalFocus,
  recentIds,
}: {
  close: () => void;
  open: (panel: Panel) => void;
  dark: boolean;
  toggleDark: () => void;
  finalFocus?: PanelFocus;
  recentIds?: readonly string[];
}) {
  const model = useVaultQuickOpenModel({ close, open, dark, toggleDark, finalFocus });
  if (model.phase !== "open") return null;

  return (
    <QuickOpenDialog
      items={model.items}
      uncachedIds={model.uncachedPages}
      selectedId={model.selected}
      recentIds={recentIds}
      commands={model.commands}
      matchesSearch={matchesVaultPageSearch}
      updatedAt={vaultPageUpdatedAt}
      onSelect={model.handleSelect}
      onExecuteCommand={model.handleExecuteCommand}
      close={close}
      finalFocus={model.openFinalFocus}
    />
  );
}
