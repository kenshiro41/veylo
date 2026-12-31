export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const label = navigator.userAgent;
  return /Mac|iPhone|iPad|iPod/i.test(label);
}

export function isShortcutHelpKey(event: KeyboardEvent) {
  if (
    event.key !== "?" ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.repeat ||
    event.defaultPrevented ||
    event.isComposing ||
    Reflect.get(event, "keyCode") === 229
  ) {
    return false;
  }
  const target = event.target;
  return !(
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.closest('input, textarea, select, [role="textbox"], [role="combobox"]'))
  );
}
