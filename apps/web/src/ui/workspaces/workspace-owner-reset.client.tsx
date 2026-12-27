import { useState, type ChangeEvent } from "react";
import { ownerRecoveryActions } from "@/application/vault.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { Notice } from "@/ui/primitives/notice.client";
import { RecoveryKeyField } from "@/ui/recovery-key-field.client";
import type { Workspace } from "@veylo/shared";

type Props = { workspace: Workspace; owner: boolean } & Pick<
  ReturnType<typeof useAsyncAction>,
  "busy" | "perform"
>;
function useOwnerRecovery({ workspace, perform }: Props) {
  const [digest, setDigest] = useState("");
  const [secret, setSecret] = useState("");
  const show = () => perform(() => ownerRecoveryActions.code(workspace.id), "", setDigest);
  const changeDigest = (event: ChangeEvent<HTMLInputElement>) => setDigest(event.target.value);
  const changeSecret = (event: ChangeEvent<HTMLInputElement>) => setSecret(event.target.value);
  const restore = () => {
    setSecret("");
    return perform(
      () => ownerRecoveryActions.restore(workspace.id, digest.trim(), secret.trim()),
      "共有を停止し、この端末で共有鍵を復旧しました",
    );
  };
  return { digest, secret, show, restore, changeDigest, changeSecret };
}

export function WorkspaceOwnerReset(props: Props) {
  const { workspace, owner, busy } = props;
  const { digest, secret, show, restore, changeDigest, changeSecret } = useOwnerRecovery(props);
  if (!workspace.keyPending) {
    return (
      <details>
        <summary>共有鍵の復旧照合コード</summary>
        <p>
          鍵の更新ごとに最新のコードを別の場所に保管してください。復旧キーは他の人に渡さないでください。
        </p>
        <Button label="復旧照合コードを表示" busy={busy} onClick={show} />
        {digest && (
          <Field label="確定済みの復旧照合コード">
            <input readOnly value={digest} />
          </Field>
        )}
      </details>
    );
  }
  if (!owner || !workspace.rotationPending) return null;
  return (
    <details>
      <summary>所有者の全端末を失った場合</summary>
      <Notice>
        共有を停止し、この端末だけに新しい共有鍵を配布します。メンバーの再参加には本人確認と新しい招待が必要です。
      </Notice>
      <p>
        登録時に別途保管した最新のコード、または本人確認済みのメンバーの端末で確認したコードを入力してください。
      </p>
      <Field label="共有鍵の復旧照合コード">
        <input autoComplete="off" value={digest} onChange={changeDigest} disabled={busy} />
      </Field>
      <RecoveryKeyField
        label="所有者の復旧キー"
        required
        value={secret}
        onChange={changeSecret}
        disabled={busy}
      />
      <Button
        label="パスキーで確認して共有停止・復旧"
        variant="destructive"
        disabled={!digest.trim() || !secret.trim()}
        busy={busy}
        onClick={restore}
      />
    </details>
  );
}
