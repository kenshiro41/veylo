import { useEffect, useState } from "react";
import {
  initializeBrowserApp,
  subscribeBrowserLifecycle,
  subscribeVaultConnection,
} from "../../application/lifecycle/browser-lifecycle.client";

export function useAppLifecycle(onLocked: () => void) {
  useEffect(initializeBrowserApp, []);
  useEffect(subscribeVaultConnection, []);
  useEffect(() => {
    window.addEventListener("veylo:locked", onLocked);
    return () => window.removeEventListener("veylo:locked", onLocked);
  }, [onLocked]);
  useEffect(subscribeBrowserLifecycle, []);
}
export function useTheme() {
  const [dark, setDark] = useState(() => localStorage.getItem("veylo-theme") === "dark");
  useEffect(() => {
    document.documentElement.dataset.mode = dark ? "dark" : "light";
    localStorage.setItem("veylo-theme", dark ? "dark" : "light");
  }, [dark]);
  return { dark, toggleDark: () => setDark((current) => !current) };
}
