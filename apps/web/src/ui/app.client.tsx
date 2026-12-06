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
import { Brand } from "@/ui/brand";
import {
  DeviceApprovalBanner,
  DeviceApprovalDialog,
  PendingApprovalModal,
} from "@/ui/devices/device-approval.client";
import { OobApprovalLinkDialog } from "@/ui/devices/oob-approval-review.client";
import { AppErrorBoundary } from "@/ui/error-boundary.client";
import { ErrorNotice } from "@/ui/error-notice.client";
import { useAppLifecycle } from "@/ui/hooks/use-app-lifecycle";
import { useAppLink } from "@/ui/hooks/use-app-link";
import { useDeviceNotifications } from "@/ui/hooks/use-device-notifications";
import { usePageNavigation } from "@/ui/hooks/use-page-navigation";
import { useTheme } from "@/ui/hooks/use-theme";
import { type OpenPanel, type Panel, type PanelFocus, type PanelReturn } from "@/ui/panel";
import Panels from "@/ui/panels.client";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { createQueryClient, queryKeys } from "@/ui/query-client";
import { WorkspaceInvitationDialog } from "@/ui/workspaces/workspace-invitation.client";
import Workspace from "@/ui/workspaces/workspace.client";
import { type Session } from "@veylo/shared";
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
function sessionInvalidated(previous: Session | null, next: Session | null) {
  if (!previous) return false;
  return (
    !next ||
    next.userId !== previous.userId ||
    next.deviceId !== previous.deviceId ||
    (previous.approved && !next.approved)
  );
}
function visiblePanel(panel: Panel, phase: VaultSnapshot["phase"]): Panel {
  return panel === "restore" || phase === "open" ? panel : null;
}
function shouldResetPanel(state: VaultSnapshot, previous: VaultSnapshot) {
  return (
    (previous.phase === "open" && state.phase !== "open") || state.selected !== previous.selected
  );
}
function resetPanelOnChange(current: Panel, state: VaultSnapshot, previous: VaultSnapshot): Panel {
  if (previous.phase === "open" && state.phase !== "open") {
    return current === "restore" ? current : null;
  }
  if (state.selected !== previous.selected && (current === "delete" || current === "history")) {
    return null;
  }
  return current;
}
function shouldClearQueryCache(previous: VaultSnapshot, next: VaultSnapshot) {
  return (
    (previous.phase === "open" && next.phase !== "open") ||
    Boolean(previous.accountId && next.accountId !== previous.accountId) ||
    sessionInvalidated(previous.session, next.session)
  );
}
function useVaultSubscriptions(
  queryClient: QueryClient,
  setPanel: Dispatch<SetStateAction<Panel>>,
  resetNotifications: () => void,
  onLeaveOpen: () => void,
) {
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
}: {
  dark: boolean;
  toggleDark: () => void;
  panel: OpenPanel;
  onRestore: () => void;
  linkNotice?: string;
  showError: boolean;
  focusGateHeading: boolean;
  navigationFocus: RefObject<HTMLButtonElement | null>;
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
      />
      {showError && <ErrorNotice />}
    </>
  );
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
    return {
      currentPanel,
      activeLink: null,
      showError: !currentPanel,
      showApprovalBanner: false,
      showApprovalModal: false,
    };
  }
  const activeLink = !currentPanel && !modalOpen ? link : null;
  return {
    currentPanel,
    activeLink,
    showError: !currentPanel && !activeLink && !modalOpen,
    showApprovalBanner: hasPending && !currentPanel && !modalOpen && !activeLink,
    showApprovalModal: modalOpen,
  };
}

function usePanelRequest() {
  const navigationFocus = useRef<HTMLButtonElement>(null);
  const [request, setRequest] = useState<{ panel: Panel; finalFocus?: PanelFocus }>({
    panel: null,
  });
  const setPanel: Dispatch<SetStateAction<Panel>> = (update) => {
    setRequest((current) => {
      const panel = typeof update === "function" ? update(current.panel) : update;
      if (panel === current.panel) return current;
      return { panel, finalFocus: panel ? current.finalFocus : undefined };
    });
  };
  const openPanel: OpenPanel = (panel, returnTo) => {
    setRequest({
      panel,
      finalFocus: panel ? resolvePanelFocus(returnTo, navigationFocus) : undefined,
    });
  };
  return { ...request, setPanel, openPanel, navigationFocus };
}

function useAppModel(queryClient: QueryClient) {
  const phase = useVault((state) => state.phase);
  const workspaceId = useVault((state) => state.workspaceId);
  const { panel, finalFocus, setPanel, openPanel, navigationFocus } = usePanelRequest();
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
  useVaultSubscriptions(queryClient, setPanel, notifications.reset, markLeaveOpen);
  const onLocked = () => {
    queryClient.clear();
    notifications.reset();
    setPanel(null);
    clear();
  };
  useAppLifecycle(onLocked);
  const { currentPanel, activeLink, showError, showApprovalBanner, showApprovalModal } =
    deriveOverlayVisibility({
      phase,
      panel,
      link,
      modalOpen: notifications.modalOpen,
      hasPending: notifications.pendingDevices.length > 0,
    });
  const linkNotice = link ? linkNotices[link.kind] : undefined;
  const openDevices = () => setPanel("devices");
  const openRestore = () => openPanel("restore");
  const closePanel = () => setPanel(null);
  return {
    dark,
    toggleDark,
    setPanel,
    openPanel,
    finalFocus,
    navigationFocus,
    reviewRef,
    approvalFinalFocus,
    phase,
    panel: currentPanel,
    panelKey:
      currentPanel === "restore" || currentPanel === "rotation"
        ? currentPanel
        : `${currentPanel}:${workspaceId}`,
    closePanel,
    linkNotice,
    activeLink,
    dismissLink: dismiss,
    showError,
    focusGateHeading,
    openDevices,
    openRestore,
    notifications,
    showApprovalBanner,
    showApprovalModal,
  };
}
function resolvePanelFocus(
  returnTo: PanelReturn | undefined,
  navigationFocus: RefObject<HTMLButtonElement | null>,
): PanelFocus | undefined {
  if (!returnTo) return undefined;
  const { origin } = returnTo;
  return {
    get current() {
      if (
        origin.isConnected &&
        !origin.disabled &&
        origin.getClientRects().length > 0 &&
        getComputedStyle(origin).visibility === "visible"
      ) {
        return origin;
      }
      return navigationFocus.current;
    },
  };
}
function AppShell() {
  const queryClient = useQueryClient();
  const {
    dark,
    toggleDark,
    setPanel,
    openPanel,
    finalFocus,
    navigationFocus,
    reviewRef,
    approvalFinalFocus,
    phase,
    panel,
    panelKey,
    closePanel,
    linkNotice,
    activeLink,
    dismissLink,
    showError,
    focusGateHeading,
    openDevices,
    openRestore,
    notifications,
    showApprovalBanner,
    showApprovalModal,
  } = useAppModel(queryClient);
  return (
    <div className={`app ${dark ? "dark" : ""}`}>
      <TurnstileChallenge>
        <VaultScreen
          dark={dark}
          toggleDark={toggleDark}
          panel={openPanel}
          onRestore={openRestore}
          linkNotice={linkNotice}
          showError={showError}
          focusGateHeading={focusGateHeading}
          navigationFocus={navigationFocus}
        />
        {phase !== "open" && (
          <IconButton
            name={dark ? "sun" : "moon"}
            label="テーマ切り替え"
            className={gateStyles.themeSwitch}
            onClick={toggleDark}
          />
        )}
        {panel && (
          <Panels
            key={panelKey}
            panel={panel}
            close={closePanel}
            open={setPanel}
            finalFocus={finalFocus}
          />
        )}
        {activeLink && (
          <AppLinkDialog link={activeLink} close={dismissLink} devices={openDevices} />
        )}
        {showApprovalBanner && (
          <DeviceApprovalBanner
            pendingDevices={notifications.pendingDevices}
            onReview={notifications.openModal}
            reviewRef={reviewRef}
          />
        )}
        {showApprovalModal && (
          <PendingApprovalModal
            pendingDevices={notifications.pendingDevices}
            isLoading={notifications.isLoading}
            close={notifications.closeModal}
            finalFocus={approvalFinalFocus}
          />
        )}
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

function AppLinkDialog({
  link,
  close,
  devices,
}: {
  link: AppLink;
  close: () => void;
  devices: () => void;
}) {
  if (link.kind === "workspace-invitation") {
    return <WorkspaceInvitationDialog invitation={link.code} close={close} devices={devices} />;
  }
  if (link.kind === "oob-approval") {
    return <OobApprovalLinkDialog key={link.requestId} requestId={link.requestId} close={close} />;
  }
  return (
    <DeviceApprovalDialog
      key={link.request ?? link.deviceId}
      id={link.deviceId}
      request={link.request}
      close={close}
      devices={devices}
    />
  );
}
