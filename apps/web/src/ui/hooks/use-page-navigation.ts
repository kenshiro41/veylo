import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import * as v from "valibot";
import { report, switchWorkspace, useVault } from "@/application/vault.client";
import { type getRouter } from "@/router";
import { idSchema } from "@veylo/shared";

function selectDefaultPage(
  state: ReturnType<typeof useVault.getState>,
  workspaceId: string,
  history: ReturnType<typeof getRouter>["history"],
) {
  const selected = state.items.find((item) => item.id === state.selected) ?? state.items.at(0);
  useVault.setState({ selected: selected?.id ?? null });
  if (selected) history.replace(`/${workspaceId}/pages/${selected.id}`);
}
function accessiblePage(requested: string, workspaceId: string, workspaces: { id: string }[]) {
  return (
    v.safeParse(idSchema, requested).success &&
    v.safeParse(idSchema, workspaceId).success &&
    workspaces.some((workspace) => workspace.id === workspaceId)
  );
}
function locationTarget(location: { pathname: string; hash: string }) {
  const { pathname, hash } = location;
  const match = /^\/([^/]+)\/pages\/([^/]+)\/?$/.exec(pathname);
  if (pathname === "/") {
    return {
      pathname,
      workspaceId: null,
      requested: new URLSearchParams(hash.slice(1)).get("page"),
    };
  }
  if (match) return { pathname, workspaceId: match[1], requested: match[2] };
  return null;
}
export function usePageNavigation() {
  const router = useRouter();
  useEffect(() => subscribePageNavigation(router), [router]);
}

function syncAccountRoute(
  history: ReturnType<typeof getRouter>["history"],
  state: ReturnType<typeof useVault.getState>,
  previous: ReturnType<typeof useVault.getState>,
) {
  if (state.phase === "setup" && previous.phase !== "setup") {
    if (history.location.pathname !== "/") history.replace("/");
    return true;
  }
  if (
    previous.accountId &&
    state.accountId &&
    state.accountId !== previous.accountId &&
    history.location.pathname !== "/"
  ) {
    history.replace("/");
  }
  return false;
}

function handleVaultNavigationChange(params: {
  history: ReturnType<typeof getRouter>["history"];
  state: ReturnType<typeof useVault.getState>;
  previous: ReturnType<typeof useVault.getState>;
  following: boolean;
  followLocation: () => Promise<void>;
}) {
  const { history, state, previous, following, followLocation } = params;
  if (syncAccountRoute(history, state, previous)) return;
  if (following || state.phase !== "open") return;
  if (previous.phase !== "open" || (!previous.workspaceId && state.workspaceId)) {
    followLocation().catch(report);
  } else if (state.workspaceId !== previous.workspaceId) {
    history.push("/");
  } else if (state.selected !== previous.selected) {
    navigateSelection(history, state, previous.selected);
  }
}

function switchLocationWorkspace(params: {
  workspaceId: string;
  previousWorkspaceId: string;
  previousSelected: string | null;
  history: ReturnType<typeof getRouter>["history"];
  canApply: () => boolean;
  selectRequested: () => void;
}) {
  const { workspaceId, previousWorkspaceId, previousSelected, history, canApply, selectRequested } =
    params;
  useVault.setState({ selected: "" });
  return switchWorkspace(workspaceId).then(
    () => {
      if (canApply()) selectRequested();
      return;
    },
    (error: unknown) => {
      const current = useVault.getState();
      if (canApply() && current.workspaceId === previousWorkspaceId && current.selected === "") {
        useVault.setState({ selected: previousSelected });
        navigateSelection(history, useVault.getState(), previousSelected);
      }
      throw error;
    },
  );
}

function subscribePageNavigation(router: ReturnType<typeof getRouter>) {
  const lifecycle = { active: true };
  let following = false;
  let again = false;
  const followCurrentLocation = () => {
    const state = useVault.getState();
    if (state.phase !== "open" || !state.workspaceId) return;
    const target = locationTarget(router.history.location);
    window.dispatchEvent(new Event("veylo:flush"));
    if (!target) return;
    const { pathname, requested } = target;
    const workspaceId = target.workspaceId ?? state.workspaceId;
    if (!requested) {
      selectDefaultPage(state, workspaceId, router.history);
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
      return switchLocationWorkspace({
        workspaceId,
        previousWorkspaceId: state.workspaceId,
        previousSelected: state.selected,
        history: router.history,
        canApply: () => lifecycle.active && !again && useVault.getState().phase === "open",
        selectRequested,
      });
    }
    selectRequested();
  };
  const shouldFollowAgain = () => lifecycle.active && again;
  const followLocation = async () => {
    if (following) {
      again = true;
      window.dispatchEvent(new Event("veylo:flush"));
      return;
    }
    following = true;
    try {
      do {
        again = false;
        const switching = followCurrentLocation();
        if (switching) await switching;
      } while (shouldFollowAgain());
    } catch (error) {
      if (lifecycle.active) report(error);
    } finally {
      following = false;
    }
  };
  const unlisten = router.history.subscribe(() => {
    followLocation().catch(report);
  });
  let last = useVault.getState();
  const unsubscribe = useVault.subscribe((state) => {
    const previous = last;
    last = state;
    if (!locationTarget(router.history.location)) return;
    handleVaultNavigationChange({
      history: router.history,
      state,
      previous,
      following,
      followLocation,
    });
    last = useVault.getState();
  });
  followLocation().catch(report);
  return () => {
    lifecycle.active = false;
    unlisten();
    unsubscribe();
  };
}
function navigateSelection(
  history: ReturnType<typeof getRouter>["history"],
  state: ReturnType<typeof useVault.getState>,
  previousSelection: string | null,
) {
  window.dispatchEvent(new Event("veylo:flush"));
  if (!state.selected) {
    if (state.selected === null && !state.items.length && history.location.pathname !== "/") {
      history.replace("/");
    }
    return;
  }
  const path = `/${state.workspaceId}/pages/${state.selected}`;
  if (history.location.pathname === path) return;
  const replace =
    history.location.pathname === "/" || !state.items.some((item) => item.id === previousSelection);
  history[replace ? "replace" : "push"](path);
}
