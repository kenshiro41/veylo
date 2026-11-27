import { Button } from "@astryxdesign/core/Button";
import { type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react";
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
import { Brand, ErrorNotice, Modal } from "@/ui/components.client";
import { DevicePairing, PendingDeviceApproval } from "@/ui/devices/device-approval.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Icon } from "@/ui/icon";

type GateStep = "approval" | "new" | "passkey" | "password" | "pending-logout";
type GateModel = ReturnType<typeof useGateModel>;
type HeadingRef = RefObject<HTMLHeadingElement | null>;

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

function useStepHeadingFocus(contentKey: string) {
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const previousKey = useRef(contentKey);
  // 初回表示時の不要なフォーカスアウトラインを避け、ステップ遷移時のみ見出しへフォーカスを移す。
  useEffect(() => {
    if (previousKey.current === contentKey) return;
    previousKey.current = contentKey;
    headingRef.current?.focus();
  }, [contentKey]);
  return headingRef;
}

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

function gateOptionProps(model: GateModel, onRestore: () => void) {
  return {
    back: model.view !== "main" ? model.back : undefined,
    busy: model.action.busy,
    hasBundle: model.hasBundle,
    recover: model.recover,
    onRestore,
    signIn: model.alternateSignIn,
    endSession: model.session ? model.endSession : undefined,
    signOut: model.step !== "new" && model.isCloudAccount ? model.signOut : undefined,
    switchAccount:
      model.step === "password" && !model.isCloudAccount ? model.switchAccount : undefined,
    openLocal: model.step === "new" && model.hasLocalVault ? model.openLocal : undefined,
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
  const contentKey = view === "main" ? step : view;
  const headingRef = useStepHeadingFocus(contentKey);
  const optionProps = step === "pending-logout" ? null : gateOptionProps(model, onRestore);
  return (
    <main className="gate">
      <div className="gate-shell">
        <header className="gate-header">
          <Brand />
          <p className="gate-subtitle">エンドツーエンド暗号化メモ</p>
        </header>
        <section className="gate-panel" aria-label="保管庫へのアクセス">
          {approvalNotice && <p className="notice">{approvalNotice}</p>}
          {linkNotice && <p className="notice">{linkNotice}</p>}
          <GateContent
            key={contentKey}
            model={model}
            onCreated={onCreated}
            headingRef={headingRef}
          />
          {optionProps && <GateOptions {...optionProps} />}
        </section>
      </div>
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
    </main>
  );
}

function GateChoice({ model, headingRef }: { model: GateModel; headingRef: HeadingRef }) {
  const { chooseSync, chooseLocal, online } = model;
  return (
    <>
      <h2 ref={headingRef} tabIndex={-1}>
        どこで使いますか？
      </h2>
      <div className="gate-actions">
        <Button
          label="複数の端末で使う"
          variant="primary"
          size="lg"
          width="100%"
          onClick={chooseSync}
          isDisabled={!online}
        />
        <Button label="この端末だけで使う" size="lg" width="100%" onClick={chooseLocal} />
      </div>
      {!online && <p className="notice">同期の設定にはインターネット接続が必要です。</p>}
    </>
  );
}

function GateStart({ model, headingRef }: { model: GateModel; headingRef: HeadingRef }) {
  const { choose, signIn, online, action } = model;
  return (
    <>
      <h2 ref={headingRef} tabIndex={-1}>
        Veylo を使い始める
      </h2>
      <div className="gate-actions">
        <Button
          label="新しく始める"
          variant="primary"
          size="lg"
          width="100%"
          onClick={choose}
          isDisabled={action.busy}
        />
        <Button
          label="既存アカウントでログイン"
          icon={<Icon name="key" />}
          size="lg"
          width="100%"
          onClick={signIn}
          isLoading={action.busy}
          isDisabled={!online}
        />
      </div>
    </>
  );
}

function GateContent({
  model,
  onCreated,
  headingRef,
}: {
  model: GateModel;
  onCreated: (key: string) => void;
  headingRef: HeadingRef;
}) {
  const { step, view, keyUpdate, legacyUpdate, online, action, confirmApproval } = model;
  const { busy } = action;
  if (view === "choose") return <GateChoice model={model} headingRef={headingRef} />;
  if (view === "local" || view === "recover" || step === "password")
    return (
      <SecretForm
        mode={view === "main" ? "password" : view}
        action={action}
        onCreated={onCreated}
        keyUpdate={keyUpdate}
        legacyUpdate={legacyUpdate}
        headingRef={headingRef}
      />
    );
  if (step === "pending-logout")
    return (
      <>
        <h2 ref={headingRef} tabIndex={-1}>
          ログアウトを完了してください
        </h2>
        <p className="notice">
          サーバーセッションの終了がまだ完了していません。オンラインに戻ってからログアウトを再試行してください。
        </p>
        <div className="gate-actions">
          <Button
            label="ログアウトを再試行"
            variant="primary"
            size="lg"
            width="100%"
            isLoading={busy}
            isDisabled={!online}
            onClick={model.signOut}
          />
        </div>
      </>
    );
  if (step === "approval")
    return (
      <>
        <h2 ref={headingRef} tabIndex={-1}>
          この端末を承認する
        </h2>
        <PendingDeviceApproval />
        <div className="gate-actions">
          <Button
            label="端末の承認を確認する"
            variant="primary"
            size="lg"
            width="100%"
            onClick={confirmApproval}
            isLoading={busy}
          />
        </div>
      </>
    );
  if (step === "new") return <GateStart model={model} headingRef={headingRef} />;
  return <PasskeyGate model={model} headingRef={headingRef} />;
}

function PasskeyGate({ model, headingRef }: { model: GateModel; headingRef: HeadingRef }) {
  const { session, keyUpdate, online, action, signIn, unlockPasskey } = model;
  const signedIn = Boolean(session?.approved);
  return (
    <>
      <h2 ref={headingRef} tabIndex={-1}>
        {signedIn ? "保管庫のロックを解除" : "保管庫にログイン"}
      </h2>
      {keyUpdate && <p className="notice">新しい鍵で解除すると同期を再開できます。</p>}
      <div className="gate-actions">
        <Button
          label={signedIn ? "パスキーで解除" : "パスキーでログイン"}
          variant="primary"
          icon={<Icon name="key" />}
          size="lg"
          width="100%"
          isLoading={action.busy}
          isDisabled={!online}
          onClick={signedIn ? unlockPasskey : signIn}
        />
      </div>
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
      <div className="gate-footer-action">
        <button className="text-button" type="button" onClick={back} disabled={busy}>
          戻る
        </button>
      </div>
    );
  return (
    <details className="gate-options">
      <summary>別の方法を使用</summary>
      <div className="gate-options-list">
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
      </div>
    </details>
  );
}
