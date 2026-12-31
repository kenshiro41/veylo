import { QueryClientProvider, type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";
import { type AppLink } from "@/application/app-link.client";
import { useVault } from "@/application/vault.client";
import Gate from "@/ui/account/gate.client";
import TurnstileChallenge from "@/ui/account/turnstile.client";
import { AppLinkDialog } from "@/ui/app-link-dialog.client";
import { AppUpdateBanner } from "@/ui/app-update-banner.client";
import { Brand } from "@/ui/brand";
import { DeviceApprovalBanner, PendingApprovalModal } from "@/ui/devices/device-approval.client";
import { AppErrorBoundary } from "@/ui/error-boundary.client";
import { ErrorNotice } from "@/ui/error-notice.client";
import { useAppLifecycle } from "@/ui/hooks/use-app-lifecycle";
import { useAppLink } from "@/ui/hooks/use-app-link";
import { useDeviceNotifications } from "@/ui/hooks/use-device-notifications";
import { usePageNavigation } from "@/ui/hooks/use-page-navigation";
import { useTheme } from "@/ui/hooks/use-theme";
import { createRecentPageHistory, type RecentPageHistory } from "@/ui/pages/quick-open-model";
import {
  type OpenPanel,
  type Panel,
  type PanelFocus,
  resetPanelOnChange,
  resolvePanelFocus,
  sessionInvalidated,
  shouldResetPanel,
} from "@/ui/panel";
import Panels from "@/ui/panels.client";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { createQueryClient, queryKeys } from "@/ui/query-client";
import Workspace from "@/ui/workspaces/workspace.client";
import gateStyles from "@/ui/account/gate.module.css";
import loadingStyles from "@/ui/loading.module.css";

const linkNotices = {
  "workspace-invitation": "保管庫を開くとワークスペースへの参加を確認できます。",
  "device-approval": "保管庫を開くと承認する端末を確認できます。",
  "oob-approval": "保管庫を開くと承認する端末を確認できます。",
};
export function RoutedApp() {
  usePageNavigation();
  return <App />;
}
type VaultSnapshot = ReturnType<typeof useVault.getState>;
function visiblePanel(panel: Panel, phase: VaultSnapshot["phase"]): Panel {
  return panel === "restore" || phase === "open" ? panel : null;
}
function shouldClearQueryCache(previous: VaultSnapshot, next: VaultSnapshot) {
  return (
    (previous.phase === "open" && next.phase !== "open") ||
    Boolean(previous.accountId && next.accountId !== previous.accountId) ||
    sessionInvalidated(previous.session, next.session)
  );
}
function useRecentPageHistory(): RecentPageHistory {
  const [recentHistory] = useState(() => createRecentPageHistory());
  useEffect(() => {
    recentHistory.record(useVault.getState());
    const unsubscribe = useVault.subscribe((state) => {
      recentHistory.record(state);
    });
    return () => {
      unsubscribe();
      recentHistory.clear();
    };
  }, [recentHistory]);
  return recentHistory;
}
function useVaultSubscriptions({
  queryClient,
  setPanel,
  resetNotifications,
  onLeaveOpen,
}: {
  queryClient: QueryClient;
  setPanel: Dispatch<SetStateAction<Panel>>;
  resetNotifications: () => void;
  onLeaveOpen: () => void;
}) {
  useEffect(() => {
    let last = useVault.getState();
    return useVault.subscribe((state) => {
      const previous = last;
      last = state;
      if (previous.phase === "open" && state.phase !== "open") onLeaveOpen();
      if (shouldResetPanel(state, previous)) {
        setPanel((current) => resetPanelOnChange(current, state, previous));
      }
      if (shouldClearQueryCache(previous, state)) {
        queryClient.clear();
        resetNotifications();
      } else if (previous.workspaceId && state.workspaceId !== previous.workspaceId) {
        queryClient.removeQueries({ queryKey: queryKeys.workspacesRoot });
      }
    });
  }, [queryClient, setPanel, resetNotifications, onLeaveOpen]);
}
function VaultScreen({
  dark,
  toggleDark,
  panel,
  onRestore,
  linkNotice,
  showError,
  focusGateHeading,
  navigationFocus,
  quickOpenOpen,
  overlayBusy,
}: {
  dark: boolean;
  toggleDark: () => void;
  panel: OpenPanel;
  onRestore: () => void;
  linkNotice?: string;
  showError: boolean;
  focusGateHeading: boolean;
  navigationFocus: RefObject<HTMLButtonElement | null>;
  quickOpenOpen: boolean;
  overlayBusy: boolean;
}) {
  const phase = useVault((state) => state.phase);
  const workspaceId = useVault((state) => state.workspaceId);
  if (phase === "loading") {
    return (
      <div className={loadingStyles.loading}>
        <Brand />
        <span>保管庫を準備しています…</span>
        {showError && <ErrorNotice />}
      </div>
    );
  }
  if (phase !== "open") {
    return (
      <Gate
        onRestore={onRestore}
        linkNotice={linkNotice}
        showError={showError}
        focusInitialHeading={focusGateHeading}
      />
    );
  }
  return (
    <>
      <Workspace
        key={workspaceId}
        dark={dark}
        toggleDark={toggleDark}
        panel={panel}
        navigationFocus={navigationFocus}
        quickOpenOpen={quickOpenOpen}
        overlayBusy={overlayBusy}
      />
      {showError && <ErrorNotice />}
    </>
  );
}
function isOtherPanelOpen(panel: Panel) {
  return panel !== null && panel !== "quick-open";
}
function deriveOverlayVisibility({
  phase,
  panel,
  link,
  modalOpen,
  hasPending,
}: {
  phase: VaultSnapshot["phase"];
  panel: Panel;
  link: AppLink | null;
  modalOpen: boolean;
  hasPending: boolean;
}) {
  const currentPanel = visiblePanel(panel, phase);
  if (phase !== "open") {
    const showError = !currentPanel;
    return {
      currentPanel,
      activeLink: null,
      showError,
      showApprovalBanner: false,
      showApprovalModal: false,
      showUpdateBanner: !currentPanel,
      overlayBusy: false,
    };
  }
  const activeLink = !currentPanel && !modalOpen ? link : null;
  const blocked = Boolean(activeLink) || modalOpen;
  const showApprovalBanner = hasPending && !currentPanel && !blocked;
  return {
    currentPanel,
    activeLink,
    showError: !currentPanel && !blocked,
    showApprovalBanner,
    showApprovalModal: modalOpen,
    showUpdateBanner: !currentPanel && !blocked && !showApprovalBanner,
    overlayBusy: blocked || isOtherPanelOpen(currentPanel),
  };
}

function usePanelRequest(recentHistory: RecentPageHistory) {
  const navigationFocus = useRef<HTMLButtonElement>(null);
  const [request, setRequest] = useState<{
    panel: Panel;
    finalFocus?: PanelFocus;
    recentPageIds?: string[];
    targetPageId?: string;
  }>({ panel: null });
  const setPanel: Dispatch<SetStateAction<Panel>> = (update) => {
    setRequest((current) => {
      const panel = typeof update === "function" ? update(current.panel) : update;
      if (panel === current.panel) return current;
      return {
        panel,
        finalFocus: panel ? current.finalFocus : undefined,
        recentPageIds: panel === "quick-open" ? current.recentPageIds : undefined,
        targetPageId: panel === "delete" ? current.targetPageId : undefined,
      };
    });
  };
  const openPanel: OpenPanel = (panel, returnTo) => {
    setRequest({
      panel,
      finalFocus: panel ? resolvePanelFocus(returnTo, navigationFocus) : undefined,
      recentPageIds: panel === "quick-open" ? recentHistory.ids(useVault.getState()) : undefined,
      targetPageId: panel === "delete" ? returnTo?.targetPageId : undefined,
    });
  };
  return { ...request, setPanel, openPanel, navigationFocus };
}

function panelCacheKey(panel: Panel, accountId: string | undefined, workspaceId: string | null) {
  if (panel === "restore" || panel === "rotation") return panel;
  return `${panel}:${accountId ?? ""}:${workspaceId ?? ""}`;
}

function useAppModel(queryClient: QueryClient) {
  const phase = useVault((state) => state.phase);
  const accountId = useVault((state) => state.accountId);
  const workspaceId = useVault((state) => state.workspaceId);
  const recentHistory = useRecentPageHistory();
  const { panel, finalFocus, recentPageIds, targetPageId, setPanel, openPanel, navigationFocus } =
    usePanelRequest(recentHistory);
  const reviewRef = useRef<HTMLButtonElement>(null);
  const [approvalFinalFocus] = useState<PanelFocus>(() => ({
    get current() {
      return reviewRef.current ?? navigationFocus.current;
    },
  }));
  const [focusGateHeading, setFocusGateHeading] = useState(false);
  const { link, dismiss, clear } = useAppLink();
  const { dark, toggleDark } = useTheme();
  const notifications = useDeviceNotifications(queryClient);
  const markLeaveOpen = () => setFocusGateHeading(true);
  useVaultSubscriptions({
    queryClient,
    setPanel,
    resetNotifications: notifications.reset,
    onLeaveOpen: markLeaveOpen,
  });
  const onLocked = () => {
    queryClient.clear();
    notifications.reset();
    recentHistory.clear();
    setPanel(null);
    clear();
  };
  useAppLifecycle(onLocked);
  const overlay = deriveOverlayVisibility({
    phase,
    panel,
    link,
    modalOpen: notifications.modalOpen,
    hasPending: notifications.pendingDevices.length > 0,
  });
  return {
    refs: { finalFocus, navigationFocus, reviewRef, approvalFinalFocus },
    state: {
      dark,
      toggleDark,
      setPanel,
      openPanel,
      recentPageIds,
      targetPageId,
      phase,
      overlay,
      panelKey: panelCacheKey(overlay.currentPanel, accountId, workspaceId),
      closePanel: () => setPanel(null),
      linkNotice: link ? linkNotices[link.kind] : undefined,
      dismissLink: dismiss,
      focusGateHeading,
      openDevices: () => setPanel("devices"),
      openRestore: () => openPanel("restore"),
      notifications,
    },
  };
}
function AppShell() {
  const queryClient = useQueryClient();
  const { refs, state } = useAppModel(queryClient);
  const { overlay, notifications } = state;
  const {
    currentPanel: panel,
    activeLink,
    showError,
    showApprovalBanner,
    showApprovalModal,
    showUpdateBanner,
  } = overlay;
  return (
    <div className={`app ${state.dark ? "dark" : ""}`}>
      <TurnstileChallenge>
        <VaultScreen
          dark={state.dark}
          toggleDark={state.toggleDark}
          panel={state.openPanel}
          onRestore={state.openRestore}
          linkNotice={state.linkNotice}
          showError={showError}
          focusGateHeading={state.focusGateHeading}
          navigationFocus={refs.navigationFocus}
          quickOpenOpen={panel === "quick-open"}
          overlayBusy={overlay.overlayBusy}
        />
        {state.phase !== "open" && (
          <IconButton
            name={state.dark ? "sun" : "moon"}
            label="テーマ切り替え"
            className={gateStyles.themeSwitch}
            onClick={state.toggleDark}
          />
        )}
        {panel && (
          <Panels
            key={state.panelKey}
            panel={panel}
            close={state.closePanel}
            open={state.setPanel}
            finalFocus={refs.finalFocus}
            recentPageIds={state.recentPageIds}
            targetPageId={state.targetPageId}
            dark={state.dark}
            toggleDark={state.toggleDark}
          />
        )}
        {activeLink && (
          <AppLinkDialog link={activeLink} close={state.dismissLink} devices={state.openDevices} />
        )}
        {showApprovalBanner && (
          <DeviceApprovalBanner
            pendingDevices={notifications.pendingDevices}
            onReview={notifications.openModal}
            onDefer={notifications.defer}
            reviewRef={refs.reviewRef}
          />
        )}
        {showApprovalModal && (
          <PendingApprovalModal
            pendingDevices={notifications.pendingDevices}
            isLoading={notifications.isLoading}
            close={notifications.closeModal}
            finalFocus={refs.approvalFinalFocus}
          />
        )}
        {showUpdateBanner && <AppUpdateBanner />}
      </TurnstileChallenge>
    </div>
  );
}
export default function App() {
  const [queryClient] = useState(createQueryClient);
  useEffect(() => () => queryClient.clear(), [queryClient]);
  return (
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <AppShell />
      </QueryClientProvider>
    </AppErrorBoundary>
  );
}
