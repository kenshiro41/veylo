import { useState, type SubmitEvent } from "react";
import { Button } from "@astryxdesign/core/Button";
import {
  useVault,
  createVault,
  openVault,
  connect,
  checkApproval,
  disconnect,
  syncInBackground,
  report,
} from "../application/vault.client";
import { Brand, Field, SecurityIcon } from "./components.client";
import { Icon } from "./icon";
import { useAsyncAction } from "./use-async-action";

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
  const cloud = useVault((state) => state.cloud);
  const approved = useVault((state) => state.approved);
  const deviceId = useVault((state) => state.deviceId);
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
        onClick={() =>
          void perform(async () => {
            if (cloud && !approved) await checkApproval();
            else await connect("login");
          })
        }
      />
      <button className="text-button restore-link" onClick={onRestore}>
        暗号化バックアップから復元
      </button>
      {cloud && !approved && (
        <>
          <p className="notice">既存端末の「設定 → 端末管理」で、この端末を承認してください。</p>
          <Field label="この端末の承認ID">
            <input readOnly value={deviceId ?? ""} />
          </Field>
          <Button
            label="セッションを終了"
            isLoading={authenticating}
            onClick={() => void perform(disconnect)}
          />
        </>
      )}
    </>
  );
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
  return (
    <>
      <Field label={recovering ? "復旧キー" : "マスターパスワード"}>
        <input
          required
          type="password"
          autoComplete={creating ? "new-password" : "current-password"}
          minLength={creating ? 12 : undefined}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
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
            onChange={(e) => setConfirm(e.target.value)}
            placeholder="もう一度入力してください"
          />
        </Field>
      )}
    </>
  );
}

export default function Gate({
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
  const [busy, setBusy] = useState(false);
  const { busy: authenticating, perform } = useAsyncAction();
  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    try {
      if (creating) {
        if (password !== confirm) throw new Error("パスワードが一致しません");
        onCreated(await createVault(password));
      } else await openVault(password, recovering);
      setPassword("");
      setConfirm("");
      syncInBackground();
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="gate">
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
      <section className="gate-form">
        <div className="gate-form-inner">
          <span className="small-icon">
            <Icon name={creating ? "plus" : "lock"} size={25} />
          </span>
          <h2>{creating ? "保管庫を作成" : "保管庫を解除"}</h2>
          <p>
            {creating
              ? "12文字以上で、複数の無関係な単語を組み合わせるか、パスワード生成機能を使って設定してください。"
              : recovering
                ? "復旧キーを入力してください。"
                : "マスターパスワードを入力してください。"}
          </p>
          <form onSubmit={(event) => void submit(event)}>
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
            <button
              className="text-button"
              onClick={() => {
                setRecovering(!recovering);
                setPassword("");
              }}
            >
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
