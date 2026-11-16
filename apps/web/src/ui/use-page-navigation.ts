import { useEffect } from "react";
import { useRouter } from "@tanstack/react-router";
import { idSchema } from "@veylo/shared";
import { report, switchWorkspace, useVault } from "../application/vault.client";

function accessiblePage(requested: string, workspaceId: string, workspaces: { id: string }[]) {
  return (
    idSchema.safeParse(requested).success &&
    idSchema.safeParse(workspaceId).success &&
    workspaces.some((workspace) => workspace.id === workspaceId)
  );
}
function locationTarget(location: { pathname: string; hash: string }, fallback: string) {
  const { pathname, hash } = location;
  const match = /^\/([^/]+)\/pages\/([^/]+)\/?$/.exec(pathname);
  return {
    pathname,
    workspaceId: match?.[1] ?? fallback,
    requested: pathname === "/" ? new URLSearchParams(hash.slice(1)).get("page") : match?.[2],
  };
}
export function usePageNavigation() {
  const router = useRouter();
  useEffect(() => {
    let active = true;
    let following = false;
    let again = false;
    const selectDefaultPage = (
      state: ReturnType<typeof useVault.getState>,
      workspaceId: string,
    ) => {
      const selected = state.items.find((item) => item.id === state.selected) ?? state.items[0];
      useVault.setState({ selected: selected?.id ?? null });
      if (selected) router.history.replace(`/${workspaceId}/pages/${selected.id}`);
    };
    const followCurrentLocation = () => {
      const state = useVault.getState();
      if (state.phase !== "open" || !state.workspaceId) return;
      const { pathname, workspaceId, requested } = locationTarget(
        router.history.location,
        state.workspaceId,
      );
      window.dispatchEvent(new Event("veylo:flush"));
      if (!requested) {
        selectDefaultPage(state, workspaceId);
        return;
      }
      if (!accessiblePage(requested, workspaceId, state.workspaces)) {
        // Never select a page from the current workspace for an inaccessible URL.
        useVault.setState({ selected: "" });
        return;
      }
      const selectRequested = () => {
        useVault.setState({ selected: requested });
        if (pathname === "/") router.history.replace(`/${workspaceId}/pages/${requested}`);
      };
      if (workspaceId !== state.workspaceId) {
        useVault.setState({ selected: "" });
        return switchWorkspace(workspaceId).then(() => {
          if (!active || again || useVault.getState().phase !== "open") return;
          selectRequested();
        });
      }
      selectRequested();
    };
    const followLocation = async () => {
      if (following) {
        again = true;
        return;
      }
      following = true;
      try {
        do {
          again = false;
          const switching = followCurrentLocation();
          if (switching) await switching;
        } while (active && again);
      } catch (error) {
        if (active) report(error);
      } finally {
        following = false;
      }
    };
    const unlisten = router.history.subscribe(() => void followLocation());
    const unsubscribe = useVault.subscribe((state, previous) => {
      const navigateSelection = () => {
        window.dispatchEvent(new Event("veylo:flush"));
        const path = `/${state.workspaceId}/pages/${state.selected}`;
        if (router.history.location.pathname === path) return;
        const replace =
          router.history.location.pathname === "/" ||
          !state.items.some((item) => item.id === previous.selected);
        router.history[replace ? "replace" : "push"](path);
      };
      if (following || state.phase !== "open") return;
      if (previous.phase !== "open" || (!previous.workspaceId && state.workspaceId)) {
        void followLocation();
      } else if (state.workspaceId !== previous.workspaceId) {
        router.history.push("/");
      } else if (state.selected !== previous.selected && state.selected) {
        navigateSelection();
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
