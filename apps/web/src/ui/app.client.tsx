import loadingStyles from "@/ui/loading.module.css";
import { Button } from "@astryxdesign/core/Button";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { QueryClientProvider, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { type Dispatch, type SetStateAction, useEffect, useState } from "react";
import { type AppLink } from "@/application/app-link.client";
import { initPostHogErrorTracking } from "@/application/observability/error-tracking.client";
import { useVault } from "@/application/vault.client";
import Gate from "@/ui/account/gate.client";
import TurnstileChallenge from "@/ui/account/turnstile.client";
import { Brand, Modal, ErrorNotice } from "@/ui/components.client";
import {
  DeviceApprovalBanner,
  DeviceApprovalDialog,
  PendingApprovalModal,
} from "@/ui/devices/devices.client";
import { AppErrorBoundary } from "@/ui/error-boundary.client";
import { useAppLifecycle, useTheme } from "@/ui/hooks/use-app-lifecycle";
import { useAppLink } from "@/ui/hooks/use-app-link";
import { useDeviceNotifications } from "@/ui/hooks/use-device-notifications";
import { usePageNavigation } from "@/ui/hooks/use-page-navigation";
import { Icon } from "@/ui/icon";
import { type Panel } from "@/ui/panel";
import Panels from "@/ui/panels.client";
import { createQueryClient, queryKeys } from "@/ui/query-client";
import { WorkspaceInvitationDialog } from "@/ui/workspaces/workspace-invitation.client";
import Workspace from "@/ui/workspaces/workspace.client";
import { type Session } from "@veylo/shared";

const linkNotices = {
  "workspace-invitation": "保管庫を開くとワークスペースへの参加を確認できます。",
  "device-approval": "保管庫を開くと承認する端末を確認できます。",
};
export function RoutedApp() {
  usePageNavigation();
  return <App />;
}
function useOpenRestore(panel: (panel: Panel) => void) {
  return () => panel("restore");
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
  if (previous.phase === "open" && state.phase !== "open")
    return current === "restore" ? current : null;
  if (state.selected !== previous.selected && (current === "delete" || current === "history"))
    return null;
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
) {
  useEffect(
    () =>
      useVault.subscribe((state, previous) => {
        if (shouldResetPanel(state, previous))
          setPanel((current) => resetPanelOnChange(current, state, previous));
        if (shouldClearQueryCache(previous, state)) {
          queryClient.clear();
          resetNotifications();
        } else if (previous.workspaceId && state.workspaceId !== previous.workspaceId)
          queryClient.removeQueries({ queryKey: queryKeys.workspacesRoot });
      }),
    [queryClient, setPanel, resetNotifications],
  );
}
function VaultScreen({
  dark,
  toggleDark,
  onCreated,
  panel,
  linkNotice,
  showError,
}: {
  dark: boolean;
  toggleDark: () => void;
  onCreated: (key: string) => void;
  panel: (panel: Panel) => void;
  linkNotice?: string;
  showError: boolean;
}) {
  const handleRestore = useOpenRestore(panel);
  const phase = useVault((state) => state.phase);
  const workspaceId = useVault((state) => state.workspaceId);
  if (phase === "loading")
    return (
      <div className={loadingStyles.loading}>
        <Brand />
        <span>保管庫を準備しています…</span>
        {showError && <ErrorNotice />}
      </div>
    );
  if (phase !== "open")
    return (
      <Gate
        onCreated={onCreated}
        onRestore={handleRestore}
        linkNotice={linkNotice}
        showError={showError}
      />
    );
  return (
    <>
      <Workspace key={workspaceId} dark={dark} toggleDark={toggleDark} panel={panel} />
      {showError && <ErrorNotice />}
    </>
  );
}
function GateThemeSwitch({ dark, toggleDark }: { dark: boolean; toggleDark: () => void }) {
  return (
    <button
      type="button"
      className="gate-theme icon-button"
      aria-label="テーマ切り替え"
      onClick={toggleDark}
    >
      <Icon name={dark ? "sun" : "moon"} />
    </button>
  );
}
function deriveOverlayVisibility({
  phase,
  panel,
  recovery,
  link,
  modalOpen,
  hasPending,
}: {
  phase: VaultSnapshot["phase"];
  panel: Panel;
  recovery: string;
  link: AppLink | null;
  modalOpen: boolean;
  hasPending: boolean;
}) {
  const currentPanel = visiblePanel(panel, phase);
  if (phase !== "open") {
    return {
      currentPanel,
      showRecovery: false,
      activeLink: null,
      showError: !currentPanel,
      showApprovalBanner: false,
      showApprovalModal: false,
    };
  }
  const showRecovery = Boolean(recovery);
  const activeLink = !currentPanel && !showRecovery ? link : null;
  return {
    currentPanel,
    showRecovery,
    activeLink,
    showError: !currentPanel && !showRecovery && !activeLink && !modalOpen,
    showApprovalBanner: hasPending && !modalOpen && !activeLink && !showRecovery,
    showApprovalModal: modalOpen,
  };
}

function useAppModel(queryClient: QueryClient) {
  const phase = useVault((state) => state.phase);
  const workspaceId = useVault((state) => state.workspaceId);
  const [panel, setPanel] = useState<Panel>(null);
  const [recovery, setRecovery] = useState("");
  const { link, dismiss, clear } = useAppLink();
  const { dark, toggleDark } = useTheme();
  const notifications = useDeviceNotifications(queryClient);
  useVaultSubscriptions(queryClient, setPanel, notifications.reset);
  const onLocked = () => {
    queryClient.clear();
    notifications.reset();
    setPanel(null);
    setRecovery("");
    clear();
  };
  useAppLifecycle(onLocked);
  const {
    currentPanel,
    showRecovery,
    activeLink,
    showError,
    showApprovalBanner,
    showApprovalModal,
  } = deriveOverlayVisibility({
    phase,
    panel,
    recovery,
    link,
    modalOpen: notifications.modalOpen,
    hasPending: notifications.pendingDevices.length > 0,
  });
  const linkNotice = link ? linkNotices[link.kind] : undefined;
  const openDevices = () => setPanel("devices");
  const close = () => setRecovery("");
  const setUpSync = () => {
    setRecovery("");
    openDevices();
  };
  const close2 = () => setPanel(null);
  return {
    dark,
    toggleDark,
    setRecovery,
    setPanel,
    phase,
    showRecovery,
    closeDialog: close,
    recovery,
    setUpSync,
    panel: currentPanel,
    panelKey:
      currentPanel === "restore" || currentPanel === "rotation"
        ? currentPanel
        : `${currentPanel}:${workspaceId}`,
    closeDialog2: close2,
    linkNotice,
    activeLink,
    dismissLink: dismiss,
    showError,
    openDevices,
    notifications,
    showApprovalBanner,
    showApprovalModal,
  };
}
function AppShell() {
  const queryClient = useQueryClient();
  const {
    dark,
    toggleDark,
    setRecovery,
    setPanel,
    phase,
    showRecovery,
    closeDialog,
    recovery,
    setUpSync,
    panel,
    panelKey,
    closeDialog2,
    linkNotice,
    activeLink,
    dismissLink,
    showError,
    openDevices,
    notifications,
    showApprovalBanner,
    showApprovalModal,
  } = useAppModel(queryClient);
  return (
    <Theme theme={neutralTheme} mode={dark ? "dark" : "light"}>
      <div className={`app ${dark ? "dark" : ""}`}>
        <TurnstileChallenge />
        <VaultScreen
          dark={dark}
          toggleDark={toggleDark}
          onCreated={setRecovery}
          panel={setPanel}
          linkNotice={linkNotice}
          showError={showError}
        />
        {phase !== "open" && <GateThemeSwitch dark={dark} toggleDark={toggleDark} />}
        {showRecovery && (
          <Modal title="復旧キーを保管してください" close={closeDialog}>
            <p>
              マスターパスワードを忘れたときに必要です。このキーを持つ人は保管庫を解除できます。安全な場所に書き留めてください。
            </p>
            <code className="recovery-key">{recovery}</code>
            <p className="muted">この画面を閉じると、復旧キーは再表示できません。</p>
            <div className="modal-actions">
              <Button label="安全な場所に保管しました" variant="primary" onClick={closeDialog} />
              <Button label="保管したので同期を設定" onClick={setUpSync} />
            </div>
          </Modal>
        )}
        {panel && <Panels key={panelKey} panel={panel} close={closeDialog2} open={setPanel} />}
        {activeLink && (
          <AppLinkDialog link={activeLink} close={dismissLink} devices={openDevices} />
        )}
        {showApprovalBanner && (
          <DeviceApprovalBanner
            pendingDevices={notifications.pendingDevices}
            onReview={notifications.openModal}
          />
        )}
        {showApprovalModal && (
          <PendingApprovalModal
            pendingDevices={notifications.pendingDevices}
            isLoading={notifications.isLoading}
            close={notifications.closeModal}
          />
        )}
      </div>
    </Theme>
  );
}
export default function App() {
  const [queryClient] = useState(createQueryClient);
  useEffect(() => initPostHogErrorTracking(), []);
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
  if (link.kind === "workspace-invitation")
    return <WorkspaceInvitationDialog invitation={link.code} close={close} devices={devices} />;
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
