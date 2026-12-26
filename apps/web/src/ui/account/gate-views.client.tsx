import { type ReactNode, useEffect, useRef } from "react";
import { Brand } from "@/ui/brand";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { Notice } from "@/ui/primitives/notice.client";
import styles from "@/ui/account/gate.module.css";

export function GateHeader() {
  return (
    <header className={styles.header}>
      <Brand />
    </header>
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
          label="パスキーで開く"
          icon={<Icon name="key" />}
          width="100%"
          onClick={signIn}
          busy={busy}
          disabled={!online}
        />
      </div>
      {!online && <Notice>同期する保管庫を開くにはインターネット接続が必要です。</Notice>}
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
      {!online && <Notice>同期の設定にはインターネット接続が必要です。</Notice>}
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
  if (back) {
    return (
      <div className={styles.options}>
        <button className={styles.textAction} type="button" onClick={back} disabled={busy}>
          戻る
        </button>
      </div>
    );
  }
  return (
    <>
      {signOut && (
        <button type="button" className={styles.textAction} disabled={busy} onClick={signOut}>
          ログアウトして別のアカウントへ
        </button>
      )}
      {switchAccount && (
        <button type="button" className={styles.textAction} disabled={busy} onClick={switchAccount}>
          別のアカウントでログイン
        </button>
      )}
      <details className={styles.options}>
        <summary>別の方法を使用</summary>
        <div className={styles.optionList}>
          {signIn && (
            <button type="button" className={styles.textAction} disabled={busy} onClick={signIn}>
              パスキーで開く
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
          {endSession && (
            <button
              type="button"
              className={styles.textAction}
              disabled={busy}
              onClick={endSession}
            >
              クラウド同期を停止
            </button>
          )}
        </div>
      </details>
    </>
  );
}
