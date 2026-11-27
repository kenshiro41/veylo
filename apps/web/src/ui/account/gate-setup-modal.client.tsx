import { Button } from "@astryxdesign/core/Button";
import { type ChangeEvent } from "react";
import { Brand, Field, Modal, SecurityIcon } from "@/ui/components.client";
import { Icon } from "@/ui/icon";
import { MAX_ACCOUNT_DISPLAY_NAME_LENGTH } from "@veylo/shared";

export function SyncSetupModal({
  recoveryKey,
  accountDisplayName,
  onChangeDisplayName,
  busy,
  close,
  finishSetup,
}: {
  recoveryKey: string;
  accountDisplayName: string;
  onChangeDisplayName: (event: ChangeEvent<HTMLInputElement>) => void;
  busy: boolean;
  close: () => void;
  finishSetup: () => Promise<void>;
}) {
  return (
    <Modal title="復旧キーを保管してください" close={close}>
      <p>パスキーを失ったときに、保存済みのデータを開くために使います。</p>
      <code className="recovery-key">{recoveryKey}</code>
      <Field label="ユーザー名（任意）">
        <input
          value={accountDisplayName}
          onChange={onChangeDisplayName}
          placeholder="例: 仕事用"
          maxLength={MAX_ACCOUNT_DISPLAY_NAME_LENGTH}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
        />
      </Field>
      <Button
        label="保管したのでパスキーを設定"
        variant="primary"
        isLoading={busy}
        onClick={finishSetup}
      />
    </Modal>
  );
}

export function GateStory() {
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
