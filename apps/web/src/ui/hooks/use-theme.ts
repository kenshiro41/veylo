import { useSyncExternalStore } from "react";

const themeKey = "veylo-theme";
const themeEvent = "veylo:theme";

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(themeEvent, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(themeEvent, onChange);
  };
}

function getSnapshot() {
  return localStorage.getItem(themeKey) === "dark";
}

function getServerSnapshot() {
  return false;
}

function toggleDark() {
  localStorage.setItem(themeKey, getSnapshot() ? "light" : "dark");
  window.dispatchEvent(new Event(themeEvent));
}

export function useTheme() {
  const dark = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return { dark, toggleDark };
}
