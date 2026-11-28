import { Brand } from "@/ui/brand.client";
import { Icon } from "@/ui/primitives/icon";
import { IconTooltip } from "@/ui/primitives/tooltip.client";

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
          <IconTooltip name="shield" label="エンドツーエンド暗号化" />
        </div>
      </div>
    </section>
  );
}

export function GateOptions({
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
