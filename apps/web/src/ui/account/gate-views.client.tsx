import { type ReactNode, useEffect, useRef } from "react";
import { Brand } from "@/ui/brand.client";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { IconTooltip } from "@/ui/primitives/tooltip.client";
import styles from "@/ui/account/gate.module.css";

export function GateHeader() {
  return (
    <header className={styles.header}>
      <Brand />
    </header>
  );
}

export function GateFooter() {
  return (
    <footer className={styles.footer}>
      <IconTooltip name="shield" label="エンドツーエンド暗号化" />
      <span>エンドツーエンド暗号化</span>
    </footer>
  );
}

export function GateHeading({
  children,
  focusOnMount,
}: {
  children: ReactNode;
  focusOnMount: boolean;
}) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusOnMount) ref.current?.focus();
  }, [focusOnMount]);
  return (
    <h1 className={styles.heading} ref={ref} tabIndex={-1}>
      {children}
    </h1>
  );
}

export function GateStart({
  choose,
  signIn,
  busy,
  online,
  focusOnMount,
}: {
  choose: () => void;
  signIn: () => void;
  busy: boolean;
  online: boolean;
  focusOnMount: boolean;
}) {
  return (
    <>
      <GateHeading focusOnMount={focusOnMount}>Veylo を使い始める</GateHeading>
      <div className={styles.actions}>
        <Button
          label="新しく始める"
          variant="primary"
          width="100%"
          onClick={choose}
          disabled={busy}
        />
        <Button
          label="既存アカウントでログイン"
          icon={<Icon name="key" />}
          width="100%"
          onClick={signIn}
          busy={busy}
          disabled={!online}
        />
      </div>
    </>
  );
}

export function GateChoice({
  chooseSync,
  chooseLocal,
  online,
  focusOnMount,
}: {
  chooseSync: () => void;
  chooseLocal: () => void;
  online: boolean;
  focusOnMount: boolean;
}) {
  return (
    <>
      <GateHeading focusOnMount={focusOnMount}>どこで使いますか？</GateHeading>
      <div className={styles.actions}>
        <Button
          label="複数の端末で使う"
          variant="primary"
          width="100%"
          onClick={chooseSync}
          disabled={!online}
        />
        <Button label="この端末だけで使う" width="100%" onClick={chooseLocal} />
      </div>
      {!online && <p className={styles.notice}>同期の設定にはインターネット接続が必要です。</p>}
    </>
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
      <div className={styles.options}>
        <button className={styles.textAction} type="button" onClick={back} disabled={busy}>
          戻る
        </button>
      </div>
    );
  return (
    <details className={styles.options}>
      <summary>別の方法を使用</summary>
      <div className={styles.optionList}>
        {signIn && (
          <button type="button" className={styles.textAction} disabled={busy} onClick={signIn}>
            パスキーでログイン
          </button>
        )}
        {openLocal && (
          <button type="button" className={styles.textAction} disabled={busy} onClick={openLocal}>
            この端末の保管庫を開く
          </button>
        )}
        {hasBundle && (
          <button type="button" className={styles.textAction} disabled={busy} onClick={recover}>
            アクセスを回復する
          </button>
        )}
        <button type="button" className={styles.textAction} disabled={busy} onClick={onRestore}>
          暗号化バックアップから復元
        </button>
        {switchAccount && (
          <button
            type="button"
            className={styles.textAction}
            disabled={busy}
            onClick={switchAccount}
          >
            別のアカウントでログイン
          </button>
        )}
        {endSession && (
          <button type="button" className={styles.textAction} disabled={busy} onClick={endSession}>
            セッションを終了
          </button>
        )}
        {signOut && (
          <button type="button" className={styles.textAction} disabled={busy} onClick={signOut}>
            ログアウト
          </button>
        )}
      </div>
    </details>
  );
}
