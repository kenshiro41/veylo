import { openDailyNote, useVault } from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";

export function showDailyNote() {
  run(async () => {
    await openDailyNote();
    const { selected } = useVault.getState();
    requestAnimationFrame(() => {
      const state = useVault.getState();
      if (state.phase !== "open" || selected !== state.selected) return;
      document.querySelector<HTMLElement>('.bn-editor[contenteditable="true"]')?.focus();
    });
  });
}
