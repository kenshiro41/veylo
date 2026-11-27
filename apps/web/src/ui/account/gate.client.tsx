import { Button } from "@astryxdesign/core/Button";
import { useState, useSyncExternalStore } from "react";
import {
  useVault,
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
import { Brand, ErrorNotice, Modal, SecurityIcon } from "@/ui/components.client";
import { DevicePairing, PendingDeviceApproval } from "@/ui/devices/device-approval.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Icon } from "@/ui/icon";

type GateStep = "approval" | "new" | "passkey" | "password" | "pending-logout";
function pendingBundle(state: ReturnType<typeof useVault.getState>) {
  return state.pendingKeys ? state.pendingKeys.bundle : state.bundle;
}

function gateStep(state: ReturnType<typeof useVault.getState>): GateStep {
  if (state.pendingLogout) return "pending-logout";
  if (state.approvalRequest || state.session?.approved === false) return "approval";
  const bundle = pendingBundle(state);
  if (bundle) return bundle.passkeyAccess ? "passkey" : "password";
  return state.accountId || state.session ? "passkey" : "new";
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

function useGateModel() {
  const step = useVault<GateStep>(gateStep);
  const hasBundle = useVault((state) => !!(state.pendingKeys || state.bundle));
  const hasLocalVault = useVault((state) => state.hasLocalVault);
  const session = useVault((state) => state.session);
  const cloudAccount = useVault(selectIsCloudAccount);
  const keyUpdate = useVault((state) => !!state.pendingKeys && !!state.bundle);
  const legacyUpdate = useVault((state) => !!state.bundle && !!state.pendingKeys?.bundle.kdf);
  const online = useSyncExternalStore(subscribeConnection, isOnline);
  const [view, setView] = useState<"main" | "choose" | "local" | "recover">("main");
  const [newRecoveryKey, setNewRecoveryKey] = useState("");
  const action = useAsyncAction();
  const back = () => setView("main");
  const signIn = () => action.perform(() => connect("login"));
  const unlockPasskey = () => action.perform(unlockWithPasskey);
  const choose = () => setView("choose");
  const chooseLocal = () => setView("local");
  const chooseSync = () => setNewRecoveryKey(generateRecoveryKey());
  const recover = () => setView("recover");
  const endSession = () => action.perform(disconnect, "", back);
  const signOut = () => action.perform(logout, "", back);
  const switchAccount = () => action.perform(closeLocalAccount, "", back);
  const openLocal = () => action.perform(() => openLocalAccount(), "", back);
  const closeSetup = () => setNewRecoveryKey("");
  const finishSetup = () => action.perform(() => createSyncedVault(newRecoveryKey), "", closeSetup);
  const confirmApproval = () => action.perform(checkApproval);
  return {
    step,
    hasBundle,
    hasLocalVault,
    session,
    isCloudAccount: cloudAccount,
    keyUpdate,
    legacyUpdate,
    online,
    view,
    newRecoveryKey,
    action,
    back,
    signIn,
    unlockPasskey,
    alternateSignIn:
      !session && step !== "passkey" && step !== "new" && step !== "pending-logout" && online
        ? signIn
        : undefined,
    choose,
    chooseLocal,
    chooseSync,
    recover,
    endSession,
    signOut,
    switchAccount,
    openLocal,
    closeSetup,
    finishSetup,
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
    switchAccount: step === "password" && !isCloudAccount ? switchAccount : undefined,
    openLocal: step === "new" && hasLocalVault ? openLocal : undefined,
  };
}

export default function Gate({
  onCreated,
  onRestore,
  linkNotice,
  showError,
}: {
  onCreated: (key: string) => void;
  onRestore: () => void;
  linkNotice?: string;
  showError: boolean;
}) {
  const model = useGateModel();
  const approvalNotice = useVault((state) => state.approvalNotice);
  const { step, view, newRecoveryKey, action, closeSetup, finishSetup } = model;
  const optionProps = step === "pending-logout" ? null : gateOptionProps(model, onRestore);
  return (
    <div className="gate">
      <GateStory />
      <section className="gate-form" aria-label="保管庫へのアクセス">
        <div className="gate-form-inner">
          {approvalNotice && <p className="notice">{approvalNotice}</p>}
          {linkNotice && <p className="notice">{linkNotice}</p>}
          <GateContent key={view === "main" ? step : view} model={model} onCreated={onCreated} />
          {optionProps && <GateOptions {...optionProps} />}
        </div>
      </section>
      {newRecoveryKey && (
        <Modal title="復旧キーを保管してください" close={closeSetup}>
          <p>パスキーを失ったときに、保存済みのデータを開くために使います。</p>
          <code className="recovery-key">{newRecoveryKey}</code>
          <Button
            label="保管したのでパスキーを設定"
            variant="primary"
            isLoading={action.busy}
            onClick={finishSetup}
          />
        </Modal>
      )}
      {showError && !newRecoveryKey && <ErrorNotice />}
    </div>
  );
}

function GateStory() {
  return (
    <section className="gate-story">
      <Brand />
      <div className="gate-message">
        <h1>
          あなたの大切を、
          <br />
          <em>あなただけに。</em>
        </h1>
        <div className="vault-art" aria-hidden="true">
          <div className="art-orbit orbit-one" />
          <div className="art-orbit orbit-two" />
          <div className="art-paper">
            <div />
            <div />
            <div />
          </div>
          <div className="art-lock">
            <Icon name="lock" size={38} />
          </div>
        </div>
        <div className="gate-promises">
          <SecurityIcon name="shield" label="エンドツーエンド暗号化" />
        </div>
      </div>
    </section>
  );
}

function focusHeading(heading: HTMLHeadingElement | null) {
  heading?.focus();
}

function renderGateChoice({ chooseSync, chooseLocal, online }: ReturnType<typeof useGateModel>) {
  return (
    <>
      <h2 ref={focusHeading} tabIndex={-1}>
        どこで使いますか？
      </h2>
      <Button
        label="複数の端末で使う"
        variant="primary"
        width="100%"
        onClick={chooseSync}
        isDisabled={!online}
      />
      <Button label="この端末だけで使う" width="100%" onClick={chooseLocal} />
      {!online && <p className="notice">同期の設定にはインターネット接続が必要です。</p>}
    </>
  );
}

function GateContent({
  model,
  onCreated,
}: {
  model: ReturnType<typeof useGateModel>;
  onCreated: (key: string) => void;
}) {
  const { step, view, keyUpdate, legacyUpdate, online, action, signIn, confirmApproval, choose } =
    model;
  const { busy } = action;
  if (view === "choose") return renderGateChoice(model);
  if (view === "local" || view === "recover" || step === "password")
    return (
      <SecretForm
        mode={view === "main" ? "password" : view}
        action={action}
        onCreated={onCreated}
        keyUpdate={keyUpdate}
        legacyUpdate={legacyUpdate}
        focusHeading={focusHeading}
      />
    );
  if (step === "pending-logout")
    return (
      <>
        <h2 ref={focusHeading} tabIndex={-1}>
          ログアウトを完了してください
        </h2>
        <p className="notice">
          サーバーセッションの終了がまだ完了していません。オンラインに戻ってからログアウトを再試行してください。
        </p>
        <Button
          label="ログアウトを再試行"
          variant="primary"
          width="100%"
          isLoading={busy}
          isDisabled={!online}
          onClick={model.signOut}
        />
      </>
    );
  if (step === "approval")
    return (
      <>
        <h2 ref={focusHeading} tabIndex={-1}>
          この端末を承認する
        </h2>
        <PendingDeviceApproval />
        <Button label="端末の承認を確認する" onClick={confirmApproval} isLoading={busy} />
      </>
    );
  if (step === "new")
    return (
      <>
        <h2 ref={focusHeading} tabIndex={-1}>
          Veylo を使い始める
        </h2>
        <Button
          label="新しく始める"
          variant="primary"
          width="100%"
          onClick={choose}
          isDisabled={busy}
        />
        <Button
          label="既存アカウントでログイン"
          icon={<Icon name="key" />}
          width="100%"
          onClick={signIn}
          isLoading={busy}
          isDisabled={!online}
        />
      </>
    );
  return <PasskeyGate model={model} />;
}

function PasskeyGate({ model }: { model: ReturnType<typeof useGateModel> }) {
  const { session, keyUpdate, online, action, signIn, unlockPasskey } = model;
  const signedIn = Boolean(session?.approved);
  return (
    <>
      <h2 ref={focusHeading} tabIndex={-1}>
        {signedIn ? "保管庫のロックを解除" : "保管庫にログイン"}
      </h2>
      {keyUpdate && <p className="notice">新しい鍵で解除すると同期を再開できます。</p>}
      <Button
        label={signedIn ? "パスキーで解除" : "パスキーでログイン"}
        variant="primary"
        icon={<Icon name="key" />}
        width="100%"
        isLoading={action.busy}
        isDisabled={!online}
        onClick={signedIn ? unlockPasskey : signIn}
      />
      {signedIn && <DevicePairing />}
      {!online && <p className="notice">オフラインです。保存済みの保管庫は復旧キーで開けます。</p>}
    </>
  );
}

function GateOptions({
  busy,
  hasBundle,
  recover,
  onRestore,
  endSession,
  signOut,
  switchAccount,
  openLocal,
  signIn,
  back,
}: {
  busy: boolean;
  hasBundle: boolean;
  recover: () => void;
  onRestore: () => void;
  endSession?: () => void;
  signOut?: () => void;
  switchAccount?: () => void;
  openLocal?: () => void;
  signIn?: () => void;
  back?: () => void;
}) {
  if (back)
    return (
      <button className="text-button" type="button" onClick={back} disabled={busy}>
        戻る
      </button>
    );
  return (
    <details className="gate-options">
      <summary>別の方法を使用</summary>
      {signIn && (
        <button type="button" className="text-button" disabled={busy} onClick={signIn}>
          パスキーでログイン
        </button>
      )}
      {openLocal && (
        <button type="button" className="text-button" disabled={busy} onClick={openLocal}>
          この端末の保管庫を開く
        </button>
      )}
      {hasBundle && (
        <button type="button" className="text-button" disabled={busy} onClick={recover}>
          アクセスを回復する
        </button>
      )}
      <button type="button" className="text-button" disabled={busy} onClick={onRestore}>
        暗号化バックアップから復元
      </button>
      {switchAccount && (
        <button type="button" className="text-button" disabled={busy} onClick={switchAccount}>
          別のアカウントでログイン
        </button>
      )}
      {endSession && (
        <button type="button" className="text-button" disabled={busy} onClick={endSession}>
          セッションを終了
        </button>
      )}
      {signOut && (
        <button type="button" className="text-button" disabled={busy} onClick={signOut}>
          ログアウト
        </button>
      )}
    </details>
  );
}
