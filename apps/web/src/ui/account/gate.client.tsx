import { type ChangeEvent, useState, useSyncExternalStore } from "react";
import {
  useVault,
  createLocalVault,
  createSyncedVault,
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
import {
  GateChoice,
  GateFooter,
  GateHeader,
  GateHeading,
  GateOptions,
  GateStart,
} from "@/ui/account/gate-views.client";
import { DevicePairing, PendingDeviceApproval } from "@/ui/devices/device-approval.client";
import { ErrorNotice } from "@/ui/error-notice.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Icon } from "@/ui/primitives/icon";
import { Modal } from "@/ui/vault-dialog.client";
import styles from "@/ui/account/gate.module.css";
import surface from "@/ui/primitives/surface.module.css";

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

function subscribeConnection(update: () => void) {
  window.addEventListener("online", update);
  window.addEventListener("offline", update);
  return () => {
    window.removeEventListener("online", update);
    window.removeEventListener("offline", update);
  };
}
const isOnline = () => navigator.onLine;

function useGateSetupModel(perform: ReturnType<typeof useAsyncAction>["perform"]) {
  const [setupKind, setSetupKind] = useState<"local" | "sync" | null>(null);
  const [newRecoveryKey, setNewRecoveryKey] = useState("");
  const [passkeyLabel, setPasskeyLabel] = useState("");
  const startSetup = (kind: "local" | "sync") => {
    setSetupKind(kind);
    setNewRecoveryKey(generateRecoveryKey());
  };
  const chooseLocal = () => startSetup("local");
  const chooseSync = () => startSetup("sync");
  const changePasskeyLabel = (event: ChangeEvent<HTMLInputElement>) =>
    setPasskeyLabel(event.target.value);
  const closeSetup = () => {
    setNewRecoveryKey("");
    setSetupKind(null);
    setPasskeyLabel("");
  };
  const finishSetup = () => {
    const label = passkeyLabel.trim() || undefined;
    return perform(
      () =>
        setupKind === "local"
          ? createLocalVault(newRecoveryKey, { passkeyName: label, accountLabel: label })
          : createSyncedVault(newRecoveryKey, label, label),
      "",
      closeSetup,
    );
  };
  return {
    newRecoveryKey,
    passkeyLabel,
    changePasskeyLabel,
    chooseLocal,
    chooseSync,
    closeSetup,
    finishSetup,
  };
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
  const keyUpdate = useVault((state) => !!state.pendingKeys && !!state.bundle);
  const online = useSyncExternalStore(subscribeConnection, isOnline);
  const [view, setView] = useState<"main" | "choose" | "recover">("main");
  const viewKey = view === "main" ? step : view;
  const [lastViewKey, setLastViewKey] = useState(viewKey);
  const [focusOnMount, setFocusOnMount] = useState(focusInitialHeading);
  if (viewKey !== lastViewKey) {
    setLastViewKey(viewKey);
    setFocusOnMount(true);
  }
  const action = useAsyncAction();
  const setup = useGateSetupModel(action.perform);
  const navigate = (next: "main" | "choose" | "recover") => setView(next);
  const back = () => navigate("main");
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
    online,
    view,
    focusOnMount,
    ...setup,
    action,
    back,
    signIn,
    unlockPasskey,
    alternateSignIn:
      !session && step !== "passkey" && step !== "new" && step !== "pending-logout" && online
        ? signIn
        : undefined,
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
    alternateSignIn,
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
    signIn: alternateSignIn,
    endSession: session ? endSession : undefined,
    signOut: step !== "new" && isCloudAccount ? signOut : undefined,
    switchAccount:
      !isCloudAccount && step !== "new" && step !== "pending-logout" ? switchAccount : undefined,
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
  const {
    step,
    view,
    newRecoveryKey,
    passkeyLabel,
    changePasskeyLabel,
    action,
    closeSetup,
    finishSetup,
  } = model;
  const viewKey = view === "main" ? step : view;
  const optionProps = step === "pending-logout" ? null : gateOptionProps(model, onRestore);
  return (
    <div className={styles.gate}>
      <main className={styles.panel}>
        <GateHeader />
        <section className={styles.card} aria-label="保管庫へのアクセス">
          {approvalNotice && <p className={surface.notice}>{approvalNotice}</p>}
          {linkNotice && <p className={surface.notice}>{linkNotice}</p>}
          <GateContent key={viewKey} model={model} />
          {optionProps && <GateOptions {...optionProps} />}
        </section>
        <GateFooter />
      </main>
      {newRecoveryKey && (
        <Modal title="復旧キーを保管してください" close={closeSetup}>
          <p>パスキーを失ったときに、保存済みのデータを開くために使います。</p>
          <code className={styles.recoveryKey} data-testid="recovery-key">
            {newRecoveryKey}
          </code>
          <Field label="パスキーの表示名（任意）">
            <input
              value={passkeyLabel}
              onChange={changePasskeyLabel}
              placeholder="例: 仕事用メモ / 自宅PC"
              maxLength={100}
              disabled={action.busy}
            />
          </Field>
          <Button
            label="保管したのでパスキーを設定"
            variant="primary"
            busy={action.busy}
            onClick={finishSetup}
          />
        </Modal>
      )}
      {showError && !newRecoveryKey && <ErrorNotice />}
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
        <p className={surface.notice}>
          サーバーセッションの終了がまだ完了していません。オンラインに戻ってからログアウトを再試行してください。
        </p>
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
        <Button label="端末の承認を確認する" onClick={confirmApproval} busy={busy} width="100%" />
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

function passkeyGatePresentation(model: ReturnType<typeof useGateModel>) {
  const { session, isCloudAccount, offlinePasskeyReady, online, signIn, unlockPasskey } = model;
  const signedIn = Boolean(session?.approved);
  const localOnly = !isCloudAccount;
  if (localOnly) {
    return {
      signedIn,
      localOnly,
      canOffline: true,
      heading: "保管庫のロックを解除",
      label: "パスキーで解除",
      disabled: false,
      onClick: unlockPasskey,
    };
  }
  const canOffline = !online && offlinePasskeyReady;
  if (canOffline) {
    return {
      signedIn,
      localOnly,
      canOffline,
      heading: "保管庫のロックを解除",
      label: "パスキーで解除（オフライン）",
      disabled: false,
      onClick: unlockPasskey,
    };
  }
  return {
    signedIn,
    localOnly,
    canOffline,
    heading: signedIn ? "保管庫のロックを解除" : "保管庫にログイン",
    label: signedIn ? "パスキーで解除" : "パスキーでログイン",
    disabled: !online,
    onClick: signedIn ? unlockPasskey : signIn,
  };
}

function PasskeyGate({ model }: { model: ReturnType<typeof useGateModel> }) {
  const { keyUpdate, online, action, focusOnMount } = model;
  const { signedIn, localOnly, canOffline, heading, label, disabled, onClick } =
    passkeyGatePresentation(model);
  return (
    <>
      <GateHeading focusOnMount={focusOnMount}>{heading}</GateHeading>
      {keyUpdate && <p className={surface.notice}>新しい鍵で解除すると同期を再開できます。</p>}
      <Button
        label={label}
        variant="primary"
        icon={<Icon name="key" />}
        width="100%"
        busy={action.busy}
        disabled={disabled}
        onClick={onClick}
      />
      {signedIn && <DevicePairing />}
      {!localOnly && !online && (
        <p className={surface.notice}>
          {canOffline
            ? "オフラインです。パスキーで保存済みの保管庫を開けます（オンライン復帰後に同期）。"
            : "オフラインです。保存済みの保管庫は復旧キーで開けます。"}
        </p>
      )}
    </>
  );
}
