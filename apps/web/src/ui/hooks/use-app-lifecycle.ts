import { useEffect } from "react";
import { startBrowserRuntime } from "@/application/lifecycle/browser-lifecycle.client";
import { useStartBrowserRuntime } from "@/ui/browser-runtime-owner";
import { useVisualViewportCssVars } from "@/ui/hooks/use-visual-viewport";

export function useAppLifecycle(onLocked: () => void) {
  useStartBrowserRuntime(startBrowserRuntime);
  useVisualViewportCssVars();
  useEffect(() => {
    window.addEventListener("veylo:locked", onLocked);
    return () => window.removeEventListener("veylo:locked", onLocked);
  }, [onLocked]);
}
