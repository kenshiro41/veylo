import { useEffect, useState } from "react";
import {
  initialize,
  lockVault,
  report,
  syncInBackground,
  useVault,
} from "../application/vault.client";
import { run } from "./use-async-action";

export function useAppLifecycle(onLocked: () => void) {
  useEffect(() => {
    run(initialize);
    if (import.meta.env.PROD && "serviceWorker" in navigator)
      void navigator.serviceWorker.register("/sw.js").catch(report);
  }, []);
  useEffect(() => {
    let last = Date.now();
    const activity = () => {
      last = Date.now();
    };
    const timer = setInterval(() => {
      if (useVault.getState().phase === "open" && Date.now() - last >= 300000) run(lockVault);
    }, 5000);
    const sync = setInterval(syncInBackground, 30000);
    const leaving = (event: BeforeUnloadEvent) => {
      if (!useVault.getState().unsaved) return;
      event.preventDefault();
    };
    window.addEventListener("pointerdown", activity);
    window.addEventListener("keydown", activity);
    window.addEventListener("online", syncInBackground);
    window.addEventListener("veylo:locked", onLocked);
    window.addEventListener("beforeunload", leaving);
    return () => {
      clearInterval(timer);
      clearInterval(sync);
      window.removeEventListener("pointerdown", activity);
      window.removeEventListener("keydown", activity);
      window.removeEventListener("online", syncInBackground);
      window.removeEventListener("veylo:locked", onLocked);
      window.removeEventListener("beforeunload", leaving);
    };
  }, [onLocked]);
}

export function useTheme() {
  const [dark, setDark] = useState(() => localStorage.getItem("veylo-theme") === "dark");
  useEffect(() => {
    document.documentElement.dataset.mode = dark ? "dark" : "light";
    localStorage.setItem("veylo-theme", dark ? "dark" : "light");
  }, [dark]);
  return { dark, toggleDark: () => setDark((current) => !current) };
}
