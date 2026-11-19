import { useEffect, useState } from "react";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { Button } from "@astryxdesign/core/Button";
import { useVault } from "../application/vault.client";
import { Brand, Modal, ErrorNotice } from "./components.client";
import { Icon } from "./icon";
import { useAppLifecycle, useTheme } from "./use-app-lifecycle";
import { usePageNavigation } from "./use-page-navigation";
import { type Panel } from "./panel";
import Gate from "./gate.client";
import Workspace from "./workspace.client";
import Panels from "./panels.client";
import TurnstileChallenge from "./turnstile.client";
import { useWorkspaceInvitation, WorkspaceInvitationDialog } from "./workspace-invitation.client";
export function RoutedApp() {
  usePageNavigation();
  return <App />;
}
function useOpenRestore(panel: (panel: Panel) => void) {
  return () => panel("restore");
}
function VaultScreen({
  dark,
  toggleDark,
  onCreated,
  panel,
  invited,
}: {
  dark: boolean;
  toggleDark: () => void;
  onCreated: (key: string) => void;
  panel: (panel: Panel) => void;
  invited: boolean;
}) {
  const handleRestore = useOpenRestore(panel);
  const phase = useVault((state) => state.phase);
  const workspaceId = useVault((state) => state.workspaceId);
  if (phase === "loading")
    return (
      <div className="loading">
        <Brand />
        <span>保管庫を準備しています…</span>
      </div>
    );
  if (phase !== "open")
    return <Gate onCreated={onCreated} onRestore={handleRestore} invited={invited} />;
  return <Workspace key={workspaceId} dark={dark} toggleDark={toggleDark} panel={panel} />;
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
function useAppModel() {
  const phase = useVault((state) => state.phase);
  const workspaceId = useVault((state) => state.workspaceId);
  const [panel, setPanel] = useState<Panel>(null);
  const [recovery, setRecovery] = useState("");
  const { invitation, dismiss } = useWorkspaceInvitation();
  const { dark, toggleDark } = useTheme();
  useEffect(
    () =>
      useVault.subscribe((state, previous) => {
        if (state.selected !== previous.selected)
          setPanel((current) => (current === "delete" || current === "history" ? null : current));
      }),
    [],
  );
  const onLocked = () => {
    setPanel(null);
    setRecovery("");
    dismiss();
  };
  useAppLifecycle(onLocked);
  const showRecovery = Boolean(recovery) && phase === "open";
  const activeInvitation = phase === "open" && !panel && !showRecovery ? invitation : null;
  const showError = !panel && !showRecovery && !activeInvitation;
  const openDevices = () => setPanel("devices");
  const close = () => setRecovery("");
  const handleClick = () => setRecovery("");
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
    handleClick: handleClick,
    panel,
    workspaceId,
    closeDialog2: close2,
    invitation,
    activeInvitation,
    dismissInvitation: dismiss,
    showError,
    openDevices,
  };
}
export default function App() {
  const {
    dark,
    toggleDark,
    setRecovery,
    setPanel,
    phase,
    showRecovery,
    closeDialog,
    recovery,
    handleClick,
    panel,
    workspaceId,
    closeDialog2,
    invitation,
    activeInvitation,
    dismissInvitation,
    showError,
    openDevices,
  } = useAppModel();
  return (
    <Theme theme={neutralTheme} mode={dark ? "dark" : "light"}>
      <div className={`app ${dark ? "dark" : ""}`}>
        <TurnstileChallenge />
        <VaultScreen
          dark={dark}
          toggleDark={toggleDark}
          onCreated={setRecovery}
          panel={setPanel}
          invited={Boolean(invitation)}
        />
        {phase !== "open" && <GateThemeSwitch dark={dark} toggleDark={toggleDark} />}
        {showRecovery && (
          <Modal title="復旧キーを保管してください" close={closeDialog}>
            <p>
              マスターパスワードを忘れたときに必要です。このキーを持つ人は保管庫を解除できます。安全な場所に書き留めてください。
            </p>
            <code className="recovery-key">{recovery}</code>
            <p className="muted">この画面を閉じると、復旧キーは再表示できません。</p>
            <Button label="安全な場所に保管しました" variant="primary" onClick={handleClick} />
          </Modal>
        )}
        {panel && (
          <Panels
            key={panel === "restore" ? panel : `${panel}:${workspaceId}`}
            panel={panel}
            close={closeDialog2}
            open={setPanel}
          />
        )}
        {activeInvitation && (
          <WorkspaceInvitationDialog
            invitation={activeInvitation}
            close={dismissInvitation}
            devices={openDevices}
          />
        )}
        {showError && <ErrorNotice />}
      </div>
    </Theme>
  );
}
