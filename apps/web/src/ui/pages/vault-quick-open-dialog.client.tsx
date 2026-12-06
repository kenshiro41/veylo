import { useEffect, useRef, useState } from "react";
import { matchesVaultPageSearch, pruneVaultPageSearch, useVault } from "@/application/vault.client";
import { QuickOpenDialog } from "@/ui/pages/quick-open-dialog.client";
import { type PanelFocus } from "@/ui/panel";

function useVaultQuickOpenModel(close: () => void, finalFocus?: PanelFocus) {
  const phase = useVault((state) => state.phase);
  const items = useVault((state) => state.items);
  const uncachedPages = useVault((state) => state.uncachedPages);
  const selected = useVault((state) => state.selected);
  const finalFocusRef = useRef(finalFocus);
  useEffect(() => {
    finalFocusRef.current = finalFocus;
  }, [finalFocus]);
  const [openFinalFocus] = useState<PanelFocus>(() => ({
    get current() {
      return useVault.getState().phase === "open" ? (finalFocusRef.current?.current ?? null) : null;
    },
  }));

  useEffect(() => {
    pruneVaultPageSearch(new Set(items.map((item) => item.id)));
  }, [items]);

  const handleSelect = (id: string) => {
    const state = useVault.getState();
    if (state.phase !== "open" || !state.items.some((item) => item.id === id)) return;
    window.dispatchEvent(new Event("veylo:flush"));
    useVault.setState({ selected: id });
    close();
  };

  return { phase, items, uncachedPages, selected, openFinalFocus, handleSelect };
}

export function VaultQuickOpenDialog({
  close,
  finalFocus,
  recentIds,
}: {
  close: () => void;
  finalFocus?: PanelFocus;
  recentIds?: readonly string[];
}) {
  const model = useVaultQuickOpenModel(close, finalFocus);
  if (model.phase !== "open") return null;

  return (
    <QuickOpenDialog
      items={model.items}
      uncachedIds={model.uncachedPages}
      selectedId={model.selected}
      recentIds={recentIds}
      matchesSearch={matchesVaultPageSearch}
      onSelect={model.handleSelect}
      close={close}
      finalFocus={model.openFinalFocus}
    />
  );
}
