import { Button } from "@astryxdesign/core/Button";
import { type ChangeEvent, type SubmitEvent, useState, useSyncExternalStore } from "react";
import {
  useVault,
  createVault,
  createSyncedVault,
  generateRecoveryKey,
  openVault,
  connect,
  unlockWithPasskey,
  checkApproval,
  disconnect,
} from "@/application/vault.client";
import { Brand, ErrorNotice, Field, Modal, SecurityIcon } from "@/ui/components.client";
import { DevicePairing, PendingDeviceApproval } from "@/ui/devices/device-approval.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Icon } from "@/ui/icon";

type GateStep = "approval" | "new" | "passkey" | "password";
function gateStep(state: ReturnType<typeof useVault.getState>): GateStep {
  if (state.approvalRequest || state.session?.approved === false) return "approval";
  const bundle = state.pendingKeys?.bundle ?? state.bundle;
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
  const session = useVault((state) => state.session);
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
  const logout = () => action.perform(disconnect, "", back);
  const closeSetup = () => setNewRecoveryKey("");
  const finishSetup = () => action.perform(() => createSyncedVault(newRecoveryKey), "", closeSetup);
  const confirmApproval = () => action.perform(checkApproval);
  return {
    step,
    hasBundle,
    session,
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
      !session && step !== "passkey" && step !== "new" && online ? signIn : undefined,
    choose,
    chooseLocal,
    chooseSync,
    recover,
    logout,
    closeSetup,
    finishSetup,
    confirmApproval,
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
  const {
    step,
    view,
    newRecoveryKey,
    action,
    back,
    alternateSignIn,
    recover,
    logout,
    session,
    hasBundle,
    closeSetup,
    finishSetup,
  } = model;
  return (
    <div className="gate">
      <GateStory />
      <section className="gate-form" aria-label="保管庫へのアクセス">
        <div className="gate-form-inner">
          {approvalNotice && <p className="notice">{approvalNotice}</p>}
          {linkNotice && <p className="notice">{linkNotice}</p>}
          <GateContent key={view === "main" ? step : view} model={model} onCreated={onCreated} />
          <GateOptions
            back={view !== "main" ? back : undefined}
            busy={action.busy}
            hasBundle={hasBundle}
            recover={recover}
            onRestore={onRestore}
            signIn={alternateSignIn}
            logout={session ? logout : undefined}
          />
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

function GateContent({
  model,
  onCreated,
}: {
  model: ReturnType<typeof useGateModel>;
  onCreated: (key: string) => void;
}) {
  const {
    step,
    view,
    keyUpdate,
    legacyUpdate,
    online,
    action,
    signIn,
    confirmApproval,
    choose,
    chooseLocal,
    chooseSync,
  } = model;
  const { busy } = action;
  if (view === "choose")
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
  if (view === "local" || view === "recover" || step === "password")
    return (
      <SecretForm
        mode={view === "main" ? "password" : view}
        action={action}
        onCreated={onCreated}
        keyUpdate={keyUpdate}
        legacyUpdate={legacyUpdate}
      />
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
  logout,
  signIn,
  back,
}: {
  busy: boolean;
  hasBundle: boolean;
  recover: () => void;
  onRestore: () => void;
  logout?: () => void;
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
      {hasBundle && (
        <button type="button" className="text-button" disabled={busy} onClick={recover}>
          アクセスを回復する
        </button>
      )}
      <button type="button" className="text-button" disabled={busy} onClick={onRestore}>
        暗号化バックアップから復元
      </button>
      {logout && (
        <button type="button" className="text-button" disabled={busy} onClick={logout}>
          セッションを終了
        </button>
      )}
    </details>
  );
}

const secretLabels = {
  local: {
    title: "この端末で使う",
    field: "マスターパスワード",
    action: "保管庫をつくる",
    autoComplete: "new-password",
  },
  password: {
    title: "保管庫を開く",
    field: "マスターパスワード",
    action: "保管庫を解除",
    autoComplete: "current-password",
  },
  recover: {
    title: "アクセスを回復する",
    field: "復旧キー",
    action: "保管庫を解除",
    autoComplete: "off",
  },
};

function useSecretForm(
  mode: keyof typeof secretLabels,
  action: ReturnType<typeof useAsyncAction>,
  onCreated: (key: string) => void,
) {
  const creating = mode === "local";
  const recovering = mode === "recover";
  const [secret, setSecret] = useState("");
  const [confirm, setConfirm] = useState("");
  const [localOnly, setLocalOnly] = useState(false);
  const { busy, perform } = action;
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(async () => {
      if (creating) {
        if (secret !== confirm) throw new Error("パスワードが一致しません");
        onCreated(await createVault(secret));
      } else await openVault(secret, recovering, localOnly);
    });
  };
  const changeSecret = (event: ChangeEvent<HTMLInputElement>) => setSecret(event.target.value);
  const changeConfirm = (event: ChangeEvent<HTMLInputElement>) => setConfirm(event.target.value);
  const changeLocalOnly = (event: ChangeEvent<HTMLInputElement>) =>
    setLocalOnly(event.target.checked);
  return {
    creating,
    recovering,
    secret,
    confirm,
    localOnly,
    busy,
    submit,
    changeSecret,
    changeConfirm,
    changeLocalOnly,
  };
}
function SecretForm({
  mode,
  action,
  onCreated,
  keyUpdate,
  legacyUpdate,
}: {
  mode: "password" | "local" | "recover";
  action: ReturnType<typeof useAsyncAction>;
  onCreated: (key: string) => void;
  keyUpdate: boolean;
  legacyUpdate: boolean;
}) {
  const labels = secretLabels[mode];
  const {
    creating,
    recovering,
    secret,
    confirm,
    localOnly,
    busy,
    submit,
    changeSecret,
    changeConfirm,
    changeLocalOnly,
  } = useSecretForm(mode, action, onCreated);
  return (
    <>
      <h2 ref={focusHeading} tabIndex={-1}>
        {labels.title}
      </h2>
      {recovering && (
        <p>この端末にあるデータを開きます。同期にはパスキーでログインしてください。</p>
      )}
      {keyUpdate && <p className="notice">新しい鍵で解除すると同期を再開できます。</p>}
      <form onSubmit={submit}>
        <Field label={labels.field}>
          <input
            type="password"
            required
            autoComplete={labels.autoComplete}
            minLength={creating ? 12 : undefined}
            value={secret}
            onChange={changeSecret}
          />
        </Field>
        {creating && (
          <Field label="マスターパスワード（確認）">
            <input
              type="password"
              required
              autoComplete="new-password"
              minLength={12}
              value={confirm}
              onChange={changeConfirm}
            />
          </Field>
        )}
        {legacyUpdate && (
          <label className="checkbox">
            <input type="checkbox" checked={localOnly} onChange={changeLocalOnly} />
            端末に保存済みの鍵で解除する
          </label>
        )}
        <Button
          label={labels.action}
          variant="primary"
          type="submit"
          isLoading={busy}
          width="100%"
        />
      </form>
    </>
  );
}
