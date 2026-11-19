import { type ComponentProps, type SubmitEvent, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import {
  useVault,
  createVault,
  openVault,
  connect,
  checkApproval,
  disconnect,
} from "../application/vault.client";
import { Brand, Field, SecurityIcon } from "./components.client";
import { Icon } from "./icon";
import { useAsyncAction } from "./use-async-action";
import { PendingDeviceApproval } from "./devices.client";
function useCloudLoginActions(perform: ReturnType<typeof useAsyncAction>["perform"]) {
  return {
    login: () => perform(() => connect("login")),
    confirmApproval: () => perform(checkApproval),
    logout: () => perform(disconnect),
  };
}
function CloudLogin({
  busy,
  perform,
  onRestore,
}: {
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
  onRestore: () => void;
}) {
  const session = useVault((state) => state.session);
  const { login, confirmApproval, logout } = useCloudLoginActions(perform);
  return (
    <>
      {!session && (
        <Button
          label="パスキーでログイン"
          icon={<Icon name="key" />}
          width="100%"
          isLoading={busy}
          onClick={login}
        />
      )}
      {session?.approved === false && (
        <>
          <PendingDeviceApproval />
          <Button
            label="端末の承認を確認する"
            width="100%"
            isLoading={busy}
            onClick={confirmApproval}
          />
        </>
      )}
      <button
        type="button"
        className="text-button restore-link"
        disabled={busy}
        onClick={onRestore}
      >
        暗号化バックアップから復元
      </button>
      {session && (
        <button type="button" className="text-button" disabled={busy} onClick={logout}>
          セッションを終了
        </button>
      )}
    </>
  );
}
function PasswordFields({
  creating,
  recovering,
  password,
  confirm,
  changePassword,
  changeConfirmation,
}: {
  creating: boolean;
  recovering: boolean;
  password: string;
  confirm: string;
  changePassword: NonNullable<ComponentProps<"input">["onChange"]>;
  changeConfirmation: NonNullable<ComponentProps<"input">["onChange"]>;
}) {
  const autoComplete = recovering ? "off" : "current-password";
  return (
    <>
      <Field label={recovering ? "復旧キー" : "マスターパスワード"}>
        <input
          required
          type="password"
          autoComplete={creating ? "new-password" : autoComplete}
          minLength={creating ? 12 : undefined}
          value={password}
          onChange={changePassword}
          placeholder={creating ? "12文字以上のパスワード" : undefined}
        />
      </Field>
      {creating && (
        <Field label="マスターパスワード（確認）">
          <input
            type="password"
            autoComplete="new-password"
            required
            minLength={12}
            value={confirm}
            onChange={changeConfirmation}
            placeholder="もう一度入力してください"
          />
        </Field>
      )}
    </>
  );
}
function useGateModel({ onCreated }: { onCreated: (key: string) => void }) {
  const phase = useVault((state) => state.phase);
  const session = useVault((state) => state.session);
  const keyUpdate = useVault((state) => !!state.pendingKeys && !!state.bundle);
  const creating = phase === "setup";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [recovering, setRecovering] = useState(false);
  const [localOnly, setLocalOnly] = useState(false);
  const { busy, perform } = useAsyncAction();
  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(async () => {
      if (creating) {
        if (password !== confirm) throw new Error("パスワードが一致しません");
        onCreated(await createVault(password));
      } else await openVault(password, recovering, keyUpdate && localOnly);
      setPassword("");
      setConfirm("");
    });
  };
  const toggleRecovery = () => {
    setRecovering(!recovering);
    setPassword("");
  };
  const changePassword: NonNullable<ComponentProps<"input">["onChange"]> = (event) =>
    setPassword(event.target.value);
  const changeConfirmation: NonNullable<ComponentProps<"input">["onChange"]> = (event) =>
    setConfirm(event.target.value);
  const changeLocalOnly: NonNullable<ComponentProps<"input">["onChange"]> = (event) =>
    setLocalOnly(event.target.checked);
  const title = creating ? (session ? "新しい端末を設定" : "保管庫を作成") : "保管庫を解除";
  return {
    creating,
    title,
    showPasswordForm: !creating || !session,
    recovering,
    handleSubmit,
    password,
    confirm,
    changePassword,
    changeConfirmation,
    busy,
    toggleRecovery,
    keyUpdate,
    localOnly,
    changeLocalOnly,
    perform,
  };
}
export default function Gate({
  onCreated,
  onRestore,
  linkNotice,
}: {
  onCreated: (key: string) => void;
  onRestore: () => void;
  linkNotice?: string;
}) {
  const {
    creating,
    title,
    showPasswordForm,
    recovering,
    handleSubmit,
    password,
    confirm,
    changePassword,
    changeConfirmation,
    busy,
    toggleRecovery,
    keyUpdate,
    localOnly,
    changeLocalOnly,
    perform,
  } = useGateModel({ onCreated });
  return (
    <div className="gate">
      <GateStory />
      <section className="gate-form">
        <div className="gate-form-inner">
          <span className="small-icon">
            <Icon name={creating ? "plus" : "lock"} size={25} />
          </span>
          <h2>{title}</h2>
          {linkNotice && <p className="notice">{linkNotice}</p>}
          {keyUpdate && (
            <p className="notice">
              鍵が更新されました。同期を続けるには、更新後のパスワードか復旧キーで解除してください。
            </p>
          )}
          {showPasswordForm && (
            <form onSubmit={handleSubmit}>
              <PasswordFields
                creating={creating}
                recovering={recovering}
                password={password}
                confirm={confirm}
                changePassword={changePassword}
                changeConfirmation={changeConfirmation}
              />
              {keyUpdate && (
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={localOnly}
                    disabled={busy}
                    onChange={changeLocalOnly}
                  />
                  端末に保存済みの鍵で解除する
                </label>
              )}
              <Button
                label={creating ? "保管庫をつくる" : "保管庫を解除"}
                variant="primary"
                type="submit"
                isLoading={busy}
                width="100%"
              />
            </form>
          )}
          {!creating && (
            <button type="button" className="text-button" disabled={busy} onClick={toggleRecovery}>
              {recovering ? "パスワードで解除する" : "復旧キーで解除する"}
            </button>
          )}
          <CloudLogin busy={busy} perform={perform} onRestore={onRestore} />
        </div>
      </section>
    </div>
  );
}
function GateStory() {
  return (
    <section className="gate-story">
      <Brand />
      <div className="gate-message">
        <span className="eyebrow">A PRIVATE SPACE FOR YOUR MIND</span>
        <h1>
          あなたの大切を、
          <br />
          <em>あなただけに。</em>
        </h1>
        <p>
          ふと浮かんだアイデアも、大切な記録も。
          <br />
          安心して置いておける、静かなワークスペース。
        </p>
        <div className="vault-art" aria-hidden="true">
          <div className="art-orbit orbit-one" />
          <div className="art-orbit orbit-two" />
          <div className="art-paper">
            <span>My little corner</span>
            <div />
            <div />
            <div />
            <small>思いついたことから、ひとつずつ。</small>
          </div>
          <div className="art-lock">
            <Icon name="lock" size={38} />
          </div>
          <span className="art-leaf">✳</span>
        </div>
        <div className="gate-promises">
          <SecurityIcon name="shield" label="エンドツーエンド暗号化" />
          <span>
            <Icon name="note" /> オフラインでも、いつも通り
          </span>
        </div>
      </div>
      <small className="gate-footer">Less noise. More peace of mind.</small>
    </section>
  );
}
