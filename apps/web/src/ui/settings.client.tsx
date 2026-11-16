import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { version as appVersion } from "../../../../package.json";
import { useVault, updatePassword, backup, rotate } from "../application/vault.client";
import { Modal, Field } from "./components.client";
import { Icon } from "./icon";
import { useAsyncAction } from "./use-async-action";
import type { Panel } from "./panel";
import DeviceSettings from "./devices.client";
import WorkspaceSettings from "./workspace-settings.client";

export default function SettingsPanel({
  initialSection,
  close,
  open,
}: {
  initialSection: string;
  close: () => void;
  open: (panel: Panel) => void;
}) {
  const [section, setSection] = useState(initialSection);
  return (
    <Modal title="設定とセキュリティ" close={close}>
      <div className="settings-tabs">
        {[
          ["general", "保管庫"],
          ["workspaces", "ワークスペース"],
          ["security", "鍵と復旧"],
          ["devices", "端末管理"],
        ].map(([id, label]) => (
          <button
            key={id}
            className={section === id ? "selected" : ""}
            onClick={() => setSection(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {section === "workspaces" ? (
        <WorkspaceSettings devices={() => setSection("devices")} />
      ) : section === "devices" ? (
        <DeviceSettings close={close} />
      ) : section === "general" ? (
        <GeneralSettings open={open} />
      ) : (
        <SecuritySettings />
      )}
    </Modal>
  );
}

function GeneralSettings({ open }: { open: (panel: Panel) => void }) {
  const [password, setPassword] = useState("");
  const { busy, message, perform } = useAsyncAction();
  return (
    <>
      <div className="settings-banner">
        <Icon name="shield" size={28} />
        <div>
          <h3>自動ロック</h3>
          <p>5分間操作がないと、保管庫は自動でロックされます。</p>
        </div>
      </div>
      <h3 className="settings-heading">インポート</h3>
      <Button label="Notionからインポート" onClick={() => open("import")} />
      <h3 className="settings-heading">暗号化バックアップ</h3>
      <p>定期的に書き出して、安全な場所に保管してください。</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void perform(
            () => backup(password),
            "暗号化バックアップを保存しました",
            (text) => {
              const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
              const a = document.createElement("a");
              a.href = url;
              a.download = `veylo-${new Date().toISOString().slice(0, 10)}.veylo`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
              setPassword("");
            },
          );
        }}
      >
        <Field label="マスターパスワードで確認">
          <input
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Button
          label="バックアップを書き出す"
          icon={<Icon name="download" />}
          type="submit"
          isLoading={busy}
        />
      </form>
      {message && (
        <p role="status" className="success">
          {message}
        </p>
      )}
      <p>Veylo {appVersion}</p>
    </>
  );
}

function SecuritySettings() {
  const action = useAsyncAction();
  return (
    <>
      <PasswordSettings {...action} />
      <div className="document-rule" />
      <RotationSettings {...action} />
      {action.message && (
        <p role="status" className="success">
          {action.message}
        </p>
      )}
    </>
  );
}

function PasswordSettings({ busy, perform }: ReturnType<typeof useAsyncAction>) {
  const [password, setPassword] = useState("");
  const [next, setNext] = useState("");
  const [recovery, setRecovery] = useState(false);
  return (
    <>
      <h3 className="settings-heading">マスターパスワードの変更</h3>
      <p>
        複数の無関係な単語を組み合わせるか、パスワード生成機能を使って設定してください。
        復旧キーを使って変更することもできます。
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void perform(async () => {
            await updatePassword(password, next, recovery);
            setPassword("");
            setNext("");
          }, "パスワードを変更しました");
        }}
      >
        <Field label={recovery ? "復旧キー" : "現在のマスターパスワード"}>
          <input
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={recovery}
            onChange={(e) => setRecovery(e.target.checked)}
          />
          復旧キーで変更する
        </label>
        <Field label="新しいマスターパスワード（12文字以上）">
          <input
            type="password"
            required
            minLength={12}
            value={next}
            onChange={(e) => setNext(e.target.value)}
            autoComplete="new-password"
          />
        </Field>
        <Button label="パスワードを変更" variant="primary" type="submit" isLoading={busy} />
      </form>
    </>
  );
}

function RotationSettings({ busy, perform }: ReturnType<typeof useAsyncAction>) {
  const bundle = useVault((state) => state.bundle);
  const [password, setPassword] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  return (
    <>
      <h3 className="settings-heading">個人保管庫の鍵をローテーション</h3>
      <p>新しい鍵で再暗号化します。変更履歴のために過去の鍵は保持します。</p>
      <Field label="マスターパスワード">
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      <Field label="復旧キー">
        <input
          type="password"
          value={recoveryKey}
          onChange={(e) => setRecoveryKey(e.target.value)}
        />
      </Field>
      <div className="modal-actions">
        {bundle?.vaults
          .filter((v) => v.kind === "notes")
          .map((v) => (
            <Button
              key={v.id}
              label="メモの鍵を更新"
              isLoading={busy}
              onClick={() =>
                void perform(async () => {
                  await rotate(v.id, password, recoveryKey);
                  setPassword("");
                  setRecoveryKey("");
                }, "鍵を更新しました")
              }
            />
          ))}
      </div>
    </>
  );
}
