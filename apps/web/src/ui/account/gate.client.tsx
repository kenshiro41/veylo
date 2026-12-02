import { useState } from "react";
import {
  useVault,
  generateRecoveryKey,
  connect,
  unlockWithPasskey,
  checkApproval,
  disconnect,
  isCloudAccount as selectIsCloudAccount,
  logout,
  openLocalAccount,
  closeLocalAccount,
} from "@/application/vault.client";
import { SecretForm } from "@/ui/account/gate-secret-form.client";
import { GateSetupDialog, type Setup } from "@/ui/account/gate-setup.client";
import {
  GateChoice,
  GateHeader,
  GateHeading,
  GateOptions,
  GateStart,
} from "@/ui/account/gate-views.client";
import { DevicePairing, PendingDeviceApproval } from "@/ui/devices/device-approval.client";
import { ErrorNotice } from "@/ui/error-notice.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { useOnlineStatus } from "@/ui/hooks/use-online-status";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { Notice } from "@/ui/primitives/notice.client";
import styles from "@/ui/account/gate.module.css";

type GateStep = "approval" | "new" | "passkey" | "migrate" | "pending-logout";
function pendingBundle(state: ReturnType<typeof useVault.getState>) {
  return state.pendingKeys ? state.pendingKeys.bundle : state.bundle;
}

function gateStep(state: ReturnType<typeof useVault.getState>): GateStep {
  if (state.pendingLogout) return "pending-logout";
  if (state.approvalRequest || state.session?.approved === false) return "approval";
  const bundle = pendingBundle(state);
  if (bundle) return bundle.passkeyAccess ? "passkey" : "migrate";
  return state.accountId || state.session ? "passkey" : "new";
}

function canOfflinePasskeyUnlock(
  state: ReturnType<typeof useVault.getState>,
  isCloudAccount: boolean,
) {
  const credentials = state.bundle?.passkeyAccess?.credentials.length ?? 0;
  if (credentials === 0) return false;
  if (!isCloudAccount) return true;
  return Boolean(
    !state.pendingLogout &&
    !state.approvalRequest &&
    !state.pendingKeys &&
    !state.deviceRevoked &&
    state.deviceFingerprint,
  );
}

function useGateSetupModel(pendingLogout: boolean) {
  const [setup, setSetup] = useState<Setup | null>(null);
  if (pendingLogout && setup) setSetup(null);
  const openSetup = (kind: Setup["kind"]) => {
    useVault.setState({ error: "" });
    setSetup({ kind, recoveryKey: generateRecoveryKey() });
  };
  const chooseLocal = () => openSetup("local");
  const chooseSync = () => openSetup("sync");
  const closeSetup = () => setSetup(null);
  return { setup: pendingLogout ? null : setup, chooseLocal, chooseSync, closeSetup };
}

function useGateModel(focusInitialHeading: boolean) {
  const step = useVault<GateStep>(gateStep);
  const hasBundle = useVault((state) => !!(state.pendingKeys || state.bundle));
  const hasLocalVault = useVault((state) => state.hasLocalVault);
  const session = useVault((state) => state.session);
  const cloudAccount = useVault(selectIsCloudAccount);
  const offlinePasskeyReady = useVault((state) =>
    canOfflinePasskeyUnlock(state, selectIsCloudAccount(state)),
  );
  const keyUpdate = useVault((state) => !!state.pendingKeys);
  const deviceRevoked = useVault((state) => state.deviceRevoked);
  const online = useOnlineStatus();
  const [requestedView, setView] = useState<"main" | "choose" | "recover">("main");
  const pendingLogout = step === "pending-logout";
  const view = pendingLogout ? "main" : requestedView;
  const viewKey = view === "main" ? step : view;
  const [lastViewKey, setLastViewKey] = useState(viewKey);
  const [focusOnMount, setFocusOnMount] = useState(focusInitialHeading);
  if (viewKey !== lastViewKey) {
    setLastViewKey(viewKey);
    setFocusOnMount(true);
    if (pendingLogout) setView("main");
  }
  const action = useAsyncAction();
  const setup = useGateSetupModel(pendingLogout);
  const navigate = (next: "main" | "choose" | "recover") => setView(next);
  const back = () => navigate("main");
  const leaveIncomplete = () => {
    setup.closeSetup();
    back();
  };
  const signIn = () => action.perform(() => connect("login"));
  const unlockPasskey = () => action.perform(unlockWithPasskey);
  const choose = () => navigate("choose");
  const recover = () => navigate("recover");
  const endSession = () => action.perform(disconnect, "", back);
  const signOut = () => action.perform(logout, "", back);
  const switchAccount = () => action.perform(closeLocalAccount, "", back);
  const openLocal = () => action.perform(() => openLocalAccount(), "", back);
  const confirmApproval = () => action.perform(checkApproval);
  return {
    step,
    hasBundle,
    hasLocalVault,
    session,
    isCloudAccount: cloudAccount,
    offlinePasskeyReady,
    keyUpdate,
    deviceRevoked,
    online,
    view,
    focusOnMount,
    ...setup,
    leaveIncomplete,
    action,
    back,
    signIn,
    unlockPasskey,
    migrationSignIn: step === "migrate" && !session && online ? signIn : undefined,
    choose,
    recover,
    endSession,
    signOut,
    switchAccount,
    openLocal,
    confirmApproval,
  };
}

function gateOptionProps(model: ReturnType<typeof useGateModel>, onRestore: () => void) {
  const {
    step,
    view,
    action,
    back,
    migrationSignIn,
    recover,
    endSession,
    signOut,
    switchAccount,
    openLocal,
    session,
    isCloudAccount,
    hasBundle,
    hasLocalVault,
  } = model;
  return {
    back: view !== "main" ? back : undefined,
    busy: action.busy,
    hasBundle,
    recover,
    onRestore,
    signIn: migrationSignIn,
    endSession: session ? endSession : undefined,
    signOut: step !== "new" && isCloudAccount ? signOut : undefined,
    switchAccount: !isCloudAccount && step !== "new" ? switchAccount : undefined,
    openLocal: step === "new" && hasLocalVault ? openLocal : undefined,
  };
}

export default function Gate({
  onRestore,
  linkNotice,
  showError,
  focusInitialHeading = false,
}: {
  onRestore: () => void;
  linkNotice?: string;
  showError: boolean;
  focusInitialHeading?: boolean;
}) {
  const model = useGateModel(focusInitialHeading);
  const approvalNotice = useVault((state) => state.approvalNotice);
  const { step, view, setup, action, closeSetup, leaveIncomplete } = model;
  const viewKey = view === "main" ? step : view;
  const optionProps = step === "pending-logout" ? null : gateOptionProps(model, onRestore);
  return (
    <div className={styles.gate}>
      <main className={styles.panel}>
        <GateHeader />
        <section className={styles.card} aria-label="保管庫へのアクセス">
          {approvalNotice && <Notice>{approvalNotice}</Notice>}
          {linkNotice && <Notice>{linkNotice}</Notice>}
          <GateContent key={viewKey} model={model} />
          {optionProps && <GateOptions {...optionProps} />}
        </section>
      </main>
      {setup && (
        <GateSetupDialog
          setup={setup}
          action={action}
          close={closeSetup}
          leaveIncomplete={leaveIncomplete}
        />
      )}
      {showError && !setup && <ErrorNotice />}
    </div>
  );
}

function GateContent({ model }: { model: ReturnType<typeof useGateModel> }) {
  const {
    step,
    view,
    focusOnMount,
    keyUpdate,
    online,
    action,
    signIn,
    confirmApproval,
    choose,
    chooseSync,
    chooseLocal,
  } = model;
  const { busy } = action;
  if (view === "choose")
    return (
      <GateChoice
        chooseSync={chooseSync}
        chooseLocal={chooseLocal}
        online={online}
        focusOnMount={focusOnMount}
      />
    );
  if (view === "recover" || step === "migrate")
    return (
      <SecretForm
        mode={view === "recover" ? "recover" : "migrate"}
        action={action}
        keyUpdate={keyUpdate}
        focusOnMount={focusOnMount}
      />
    );
  if (step === "pending-logout")
    return (
      <>
        <GateHeading focusOnMount={focusOnMount}>ログアウトを完了してください</GateHeading>
        <Notice>
          サーバー側のログアウト処理が完了していません。オンラインに戻ってからログアウトを再試行してください。
        </Notice>
        <Button
          label="ログアウトを再試行"
          variant="primary"
          width="100%"
          busy={busy}
          disabled={!online}
          onClick={model.signOut}
        />
      </>
    );
  if (step === "approval")
    return (
      <>
        <GateHeading focusOnMount={focusOnMount}>この端末を承認する</GateHeading>
        <PendingDeviceApproval />
        <Button label="承認状態を確認" onClick={confirmApproval} busy={busy} width="100%" />
      </>
    );
  if (step === "new")
    return (
      <GateStart
        choose={choose}
        signIn={signIn}
        busy={busy}
        online={online}
        focusOnMount={focusOnMount}
      />
    );
  return <PasskeyGate model={model} />;
}

function passkeyAccess(model: ReturnType<typeof useGateModel>) {
  const { online, isCloudAccount, offlinePasskeyReady, deviceRevoked, session } = model;
  const signedIn = session?.approved === true;
  if (!isCloudAccount) return { signedIn, heading: "保管庫のロックを解除" };
  if (!online)
    return {
      signedIn,
      heading: "保管庫のロックを解除",
      notice: offlineAccessHelp(model),
      disabled: !offlinePasskeyReady,
    };
  if (signedIn) return { signedIn, heading: "保管庫のロックを解除" };
  return {
    signedIn,
    heading: "保管庫にログイン",
    reconnect: true,
    description: deviceRevoked
      ? "この端末は失効済みです。同じアカウントのパスキーで開き、端末の再承認に進んでください。"
      : "クラウド同期は停止中です。同じアカウントで保管庫を開くと再接続します。",
  };
}

function PasskeyGate({ model }: { model: ReturnType<typeof useGateModel> }) {
  const { keyUpdate, online, action, focusOnMount, signIn, unlockPasskey } = model;
  const { signedIn, heading, notice, disabled, reconnect, description } = passkeyAccess(model);
  return (
    <>
      <GateHeading focusOnMount={focusOnMount}>{heading}</GateHeading>
      {description && <p className={styles.description}>{description}</p>}
      {keyUpdate && online && <Notice>新しい鍵で開くと同期を再開できます。</Notice>}
      {notice && <Notice>{notice}</Notice>}
      <Button
        label="パスキーで開く"
        variant="primary"
        icon={<Icon name="key" />}
        width="100%"
        busy={action.busy}
        disabled={disabled}
        onClick={reconnect ? signIn : unlockPasskey}
      />
      {signedIn && <DevicePairing />}
    </>
  );
}

function offlineAccessHelp({
  deviceRevoked,
  keyUpdate,
  hasBundle,
  offlinePasskeyReady,
}: ReturnType<typeof useGateModel>) {
  if (offlinePasskeyReady)
    return "オフラインで開きます。クラウド同期はオンライン復帰後に利用できます。";
  if (deviceRevoked) return "この端末は失効済みです。オンラインに戻って再承認してください。";
  if (!hasBundle) return "この端末に保管庫がありません。オンラインに戻って開いてください。";
  if (keyUpdate) return "鍵が更新されています。オンラインに戻るか、復旧キーを使ってください。";
  return "この端末ではオフラインでパスキーを使えません。オンラインに戻るか、復旧キーを使ってください。";
}
