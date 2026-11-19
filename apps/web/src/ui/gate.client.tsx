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
function useCloudLoginModel({
  busy,
  authenticating,
  perform,
  onRestore,
}: {
  busy: boolean;
  authenticating: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
  onRestore: () => void;
}) {
  const cloud = useVault((state) => state.cloud);
  const approved = useVault((state) => state.approved);
  const deviceId = useVault((state) => state.deviceId);
  const authenticate = () =>
    perform(async () => {
      if (cloud && !approved) await checkApproval();
      else await connect("login");
    });
  const endSession = () => perform(disconnect);
  return {
    cloud,
    approved,
    busy,
    authenticating,
    authenticate,
    onRestore,
    deviceId,
    endSession,
  };
}
function CloudLogin({
  busy,
  authenticating,
  perform,
  onRestore,
}: {
  busy: boolean;
  authenticating: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
  onRestore: () => void;
}) {
  const { cloud, approved, authenticate, deviceId, endSession } = useCloudLoginModel({
    busy,
    authenticating,
    perform,
    onRestore,
  });
  return (
    <>
      <div className="gate-divider">
        <span>別の端末で利用していますか？</span>
      </div>
      <Button
        label={cloud && !approved ? "端末の承認を確認する" : "パスキーでログイン"}
        icon={<Icon name="key" />}
        width="100%"
        isLoading={busy || authenticating}
        onClick={authenticate}
      />
      <button type="button" className="text-button restore-link" onClick={onRestore}>
        暗号化バックアップから復元
      </button>
      {cloud && !approved && (
        <>
          <p className="notice">既存端末の「設定 → 端末管理」で、この端末を承認してください。</p>
          <Field label="この端末の承認ID">
            <input readOnly value={deviceId ?? ""} />
          </Field>
          <Button label="セッションを終了" isLoading={authenticating} onClick={endSession} />
        </>
      )}
    </>
  );
}
function usePasswordFieldsModel({
  creating,
  recovering,
  password,
  confirm,
  setPassword,
  setConfirm,
}: {
  creating: boolean;
  recovering: boolean;
  password: string;
  confirm: string;
  setPassword: (value: string) => void;
  setConfirm: (value: string) => void;
}) {
  const changePassword: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setPassword(e.target.value);
  const changeConfirmation: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setConfirm(e.target.value);
  return {
    recovering,
    creating,
    password,
    changePassword,
    confirm,
    changeConfirmation,
  };
}
function PasswordFields({
  creating,
  recovering,
  password,
  confirm,
  setPassword,
  setConfirm,
}: {
  creating: boolean;
  recovering: boolean;
  password: string;
  confirm: string;
  setPassword: (value: string) => void;
  setConfirm: (value: string) => void;
}) {
  const { changePassword, changeConfirmation } = usePasswordFieldsModel({
    creating,
    recovering,
    password,
    confirm,
    setPassword,
    setConfirm,
  });
  return (
    <>
      <Field label={recovering ? "復旧キー" : "マスターパスワード"}>
        <input
          required
          type="password"
          autoComplete={creating ? "new-password" : "current-password"}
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
function useGateModel({
  onCreated,
  onRestore,
}: {
  onCreated: (key: string) => void;
  onRestore: () => void;
}) {
  const phase = useVault((state) => state.phase);
  const creating = phase === "setup";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [recovering, setRecovering] = useState(false);
  const { busy, perform: open } = useAsyncAction();
  const { busy: authenticating, perform } = useAsyncAction();
  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return open(async () => {
      if (creating) {
        if (password !== confirm) throw new Error("パスワードが一致しません");
        onCreated(await createVault(password));
      } else await openVault(password, recovering);
      setPassword("");
      setConfirm("");
    });
  };
  const toggleRecovery = () => {
    setRecovering(!recovering);
    setPassword("");
  };
  const description = creating
    ? "12文字以上で、複数の無関係な単語を組み合わせるか、パスワード生成機能を使って設定してください。"
    : recovering
      ? "復旧キーを入力してください。"
      : "マスターパスワードを入力してください。";
  return {
    creating,
    description,
    recovering,
    handleSubmit,
    password,
    confirm,
    setPassword,
    setConfirm,
    busy,
    authenticating,
    toggleRecovery,
    perform,
    onRestore,
  };
}
export default function Gate({
  onCreated,
  onRestore,
  invited = false,
}: {
  onCreated: (key: string) => void;
  onRestore: () => void;
  invited?: boolean;
}) {
  const {
    creating,
    description,
    recovering,
    handleSubmit,
    password,
    confirm,
    setPassword,
    setConfirm,
    busy,
    authenticating,
    toggleRecovery,
    perform,
  } = useGateModel({ onCreated, onRestore });
  return (
    <div className="gate">
      <GateStory />
      <section className="gate-form">
        <div className="gate-form-inner">
          <span className="small-icon">
            <Icon name={creating ? "plus" : "lock"} size={25} />
          </span>
          <h2>{creating ? "保管庫を作成" : "保管庫を解除"}</h2>
          {invited && (
            <p className="notice">保管庫を開くとワークスペースへの参加を確認できます。</p>
          )}
          <p>{description}</p>
          <form onSubmit={handleSubmit}>
            <PasswordFields
              creating={creating}
              recovering={recovering}
              password={password}
              confirm={confirm}
              setPassword={setPassword}
              setConfirm={setConfirm}
            />
            <Button
              label={creating ? "保管庫をつくる" : "保管庫を解除"}
              variant="primary"
              type="submit"
              isLoading={busy || authenticating}
              width="100%"
            />
          </form>
          <p className="form-hint">
            <Icon name="lock" size={14} /> パスワードと復号済みデータは、この端末から出ません。
          </p>
          {!creating && (
            <button type="button" className="text-button" onClick={toggleRecovery}>
              {recovering ? "パスワードで解除する" : "復旧キーで解除する"}
            </button>
          )}
          <CloudLogin
            busy={busy}
            authenticating={authenticating}
            perform={perform}
            onRestore={onRestore}
          />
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
