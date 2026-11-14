import { useEffect } from "react";
import { useRouter } from "@tanstack/react-router";
import { idSchema } from "@veylo/shared";
import { report, switchWorkspace, useVault } from "../application/vault.client";

export function usePageNavigation() {
  const router = useRouter();
  useEffect(() => {
    let active = true;
    let following = false;
    let again = false;
    const followLocation = async () => {
      if (following) {
        again = true;
        return;
      }
      following = true;
      try {
        do {
          again = false;
          const state = useVault.getState();
          if (state.phase !== "open" || !state.workspaceId) break;
          const { pathname, hash } = router.history.location;
          const match = /^\/([^/]+)\/pages\/([^/]+)\/?$/.exec(pathname);
          const workspaceId = match?.[1] ?? state.workspaceId;
          const requested =
            pathname === "/" ? new URLSearchParams(hash.slice(1)).get("page") : match?.[2];
          window.dispatchEvent(new Event("veylo:flush"));
          if (!requested) {
            const selected =
              state.items.find((item) => item.id === state.selected) ?? state.items[0];
            useVault.setState({ selected: selected?.id ?? null });
            if (selected) router.history.replace(`/${workspaceId}/pages/${selected.id}`);
            continue;
          }
          if (
            !idSchema.safeParse(requested).success ||
            !idSchema.safeParse(workspaceId).success ||
            !state.workspaces.some((workspace) => workspace.id === workspaceId)
          ) {
            // Never select a page from the current workspace for an inaccessible URL.
            useVault.setState({ selected: "" });
            continue;
          }
          if (workspaceId !== state.workspaceId) {
            useVault.setState({ selected: "" });
            await switchWorkspace(workspaceId);
            if (!active || again || useVault.getState().phase !== "open") continue;
          }
          useVault.setState({ selected: requested });
          if (pathname === "/") router.history.replace(`/${workspaceId}/pages/${requested}`);
        } while (active && again);
      } catch (error) {
        if (active) report(error);
      } finally {
        following = false;
      }
    };
    const unlisten = router.history.subscribe(() => void followLocation());
    const unsubscribe = useVault.subscribe((state, previous) => {
      if (following || state.phase !== "open") return;
      if (previous.phase !== "open" || (!previous.workspaceId && state.workspaceId)) {
        void followLocation();
      } else if (state.workspaceId !== previous.workspaceId) {
        router.history.push("/");
      } else if (state.selected !== previous.selected && state.selected) {
        window.dispatchEvent(new Event("veylo:flush"));
        const path = `/${state.workspaceId}/pages/${state.selected}`;
        if (router.history.location.pathname === path) return;
        const replace =
          router.history.location.pathname === "/" ||
          !state.items.some((item) => item.id === previous.selected);
        router.history[replace ? "replace" : "push"](path);
      }
    });
    void followLocation();
    return () => {
      active = false;
      unlisten();
      unsubscribe();
    };
  }, [router]);
}
