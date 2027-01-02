import { useState } from "react";
import {
  accountErasureStatus,
  submittedAccounts,
  commitAccountErasure,
  prepareAccountErasure,
  readErasureReceipt,
  resetAccountErasure,
} from "@/application/account/account-erasure.client";
import { useVault, isCloudAccount } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";

const isErasureReviewLocalhost =
  typeof window !== "undefined" &&
  (import.meta.env.DEV || import.meta.env.VITE_ACCOUNT_ERASURE_REVIEW === "1") &&
  (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");

export function AccountErasureSettings() {
  const accountId = useVault((state) => (isCloudAccount(state) ? state.accountId : undefined));
  return isErasureReviewLocalhost && accountId ? (
    <ErasureForm key={accountId} accountId={accountId} />
  ) : null;
}
function useErasureForm(accountId: string) {
  const [receipt, setReceipt] = useState(() => readErasureReceipt(accountId));
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const { busy, message, perform } = useAsyncAction();

  const prepare = () => {
    setError("");
    return perform(
      async () => {
        const next = await prepareAccountErasure(accountId);
        setReceipt(next);
        setSelected([]);
        setConfirmation("");
      },
      "退会対象を確認しました",
      undefined,
      (reason) =>
        setError(reason instanceof Error ? reason.message : "退会対象を確認できませんでした"),
    );
  };
  const refreshStatus = () => {
    setError("");
    return perform(
      async () => {
        const status = await accountErasureStatus(accountId);
        if (status.status === "complete") setReceipt(undefined);
        return status;
      },
      (result) =>
        result.status === "complete" ? "退会処理が完了しました" : "退会処理は継続中です",
      undefined,
      (reason) =>
        setError(reason instanceof Error ? reason.message : "処理状況を確認できませんでした"),
    );
  };
  const commit = () => {
    if (!receipt || selected.length !== receipt.workspaceIds.length || confirmation !== "DELETE") {
      return;
    }
    setError("");
    return perform(
      () => commitAccountErasure(accountId, selected),
      (status) => (status === "complete" ? "退会処理が完了しました" : "退会処理を開始しました"),
      undefined,
      (reason) => {
        setReceipt(readErasureReceipt(accountId));
        setError(reason instanceof Error ? reason.message : "退会処理に失敗しました");
      },
    );
  };

  function reset() {
    resetAccountErasure(accountId);
    setReceipt(undefined);
    setError("");
  }
  function changeConfirmation(e: React.ChangeEvent<HTMLInputElement>) {
    setConfirmation(e.currentTarget.value);
  }
  function toggle(e: React.ChangeEvent<HTMLInputElement>) {
    const { checked, value } = e.currentTarget;
    setSelected((current) =>
      checked ? [...current, value] : current.filter((id) => id !== value),
    );
  }
  return {
    reset,
    toggle,
    changeConfirmation,
    busy,
    receipt,
    selected,
    confirmation,
    prepare,
    refreshStatus,
    commit,
    error,
    message,
  };
}
function ErasureForm({ accountId }: { accountId: string }) {
  const {
    reset,
    toggle,
    changeConfirmation,
    busy,
    receipt,
    selected,
    confirmation,
    prepare,
    refreshStatus,
    commit,
    error,
    message,
  } = useErasureForm(accountId);
  return (
    <>
      <SectionHeading>クラウドアカウントの退会（開発環境）</SectionHeading>
      <p>
        対象アカウント（{accountId}
        ）の全端末のアクセスを停止し、クラウドの全履歴・添付・鍵を消去します。取り消せません。他端末の未送信編集や、すでに受領されたコピーは回収できません。
      </p>
      <p>
        全端末で同期を終え、必要なら事前にバックアップを書き出してください。バックアップは同じ保管庫用で、履歴全体や別アカウントへの復元は保証されません。端末のデータは残ります。
      </p>
      <p>参加先から脱退し、所有先のメンバーと招待がなくなってから進めてください。</p>
      {!receipt ? (
        <Button label="退会対象を確認" disabled={busy} onClick={prepare} />
      ) : receipt.submitted ? (
        <div>
          <Button label="処理状況を確認" disabled={busy} onClick={refreshStatus} />
          <Button label="退会対象を再確認" disabled={busy} onClick={prepare} />
        </div>
      ) : (
        <div>
          {receipt.workspaceIds.length === 0 ? (
            <p>所有する共有ワークスペースはありません。</p>
          ) : (
            receipt.workspaceIds.map((id) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={selected.includes(id)}
                  value={id}
                  onChange={toggle}
                />
                過去の共同編集を含めてこの共有ワークスペースを消去（{id}）
              </label>
            ))
          )}
          <p>
            パスキーで再認証し、確認のため「DELETE」と入力して送信します。処理は中断後も再開できます。
          </p>
          <label>
            「DELETE」と入力して確認
            <input value={confirmation} onChange={changeConfirmation} />
          </label>
          <div>
            <Button
              label="退会を確定"
              variant="destructive"
              disabled={
                busy || selected.length !== receipt.workspaceIds.length || confirmation !== "DELETE"
              }
              onClick={commit}
            />
            <Button label="処理状況を確認" disabled={busy} onClick={refreshStatus} />
            <Button label="期限切れの準備をやり直す" disabled={busy} onClick={reset} />
          </div>
        </div>
      )}
      {error && <Notice variant="error">{error}</Notice>}
      {message && <Notice variant="success">{message}</Notice>}
    </>
  );
}

export function ErasureReceipts() {
  if (!isErasureReviewLocalhost) return null;
  return submittedAccounts().map((id) => <ReceiptStatus key={id} id={id} />);
}
function useReceiptStatus(id: string) {
  const { perform, busy, message } = useAsyncAction();
  const [done, setDone] = useState(false);
  const check = () =>
    perform(
      () => accountErasureStatus(id),
      (result) =>
        result.status === "complete" ? "クラウドデータの消去が完了しました" : "消去処理中です",
      (result) => setDone(result.status === "complete"),
    );
  return { check, busy, done, message };
}
function ReceiptStatus({ id }: { id: string }) {
  const { check, busy, done, message } = useReceiptStatus(id);
  return done ? (
    <Notice>{message}</Notice>
  ) : (
    <>
      <Button label={"退会の処理状況を確認（" + id + "）"} onClick={check} busy={busy} />
      {message && <Notice>{message}</Notice>}
    </>
  );
}
