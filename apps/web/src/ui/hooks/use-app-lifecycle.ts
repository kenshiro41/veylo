import { useEffect } from "react";
import {
  initializeBrowserApp,
  subscribeBrowserLifecycle,
  subscribeVaultConnection,
} from "@/application/lifecycle/browser-lifecycle.client";

export function useAppLifecycle(onLocked: () => void) {
  useEffect(initializeBrowserApp, []);
  useEffect(subscribeVaultConnection, []);
  useEffect(() => {
    window.addEventListener("veylo:locked", onLocked);
    return () => window.removeEventListener("veylo:locked", onLocked);
  }, [onLocked]);
  useEffect(subscribeBrowserLifecycle, []);
}
