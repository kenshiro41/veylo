import {
  type ChangeEvent,
  type ComponentProps,
  type SubmitEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import type { AvatarCrop } from "@/application/account/avatar-crop";
import {
  type AvatarCropSource,
  prepareAvatarCropSource,
} from "@/application/account/avatar-image.client";
import { type ProfileSyncStatus } from "@/application/vault-state.client";
import {
  connect,
  removeAccountAvatar,
  updateAccountAvatar,
  updateAccountDisplayName,
  useVault,
} from "@/application/vault.client";
import { AvatarCropDialog } from "@/ui/devices/avatar-crop-dialog.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import { MemberAvatar } from "@/ui/primitives/member-avatar.client";
import { RecoveryKeyField } from "@/ui/recovery-key-field.client";
import { MAX_ACCOUNT_DISPLAY_NAME_LENGTH } from "@veylo/shared";
import styles from "@/ui/primitives/surface.module.css";

function displayNameStatusMessage(result: "updated" | "unsupported" | "failed") {
  if (result === "updated") return "アカウント表示名を更新しました";
  if (result === "unsupported") {
    return "アカウント表示名を保存しました（このブラウザでは既存パスキーへの自動反映に未対応です）";
  }
  return "アカウント表示名を保存しました（既存パスキーへの自動反映に失敗しました）";
}

function profileSyncMessage(status: ProfileSyncStatus | undefined): string {
  if (!status || status.totalCount === 0 || status.state === "idle") return "";
  if (status.state === "syncing") {
    return `共有ワークスペース（${status.totalCount}件）へプロフィールを反映しています…`;
  }
  if (status.state === "synced") {
    return `共有ワークスペース（${status.syncedCount}件）へプロフィールを反映しました`;
  }
  if (status.state === "offline") {
    return "オフラインのため、共有ワークスペースへのプロフィール反映は再接続後に自動で行われます";
  }
  return `一部の共有ワークスペース（${status.failedCount}件）へのプロフィール反映が保留中です。再接続または次回の同期で自動的に再試行されます。`;
}

function useAccountDisplayNameForm(currentName: string) {
  const [draft, setDraft] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const { busy, perform } = useAsyncAction();
  const name = draft ?? currentName;
  const changeName = (e: ChangeEvent<HTMLInputElement>) => setDraft(e.target.value);
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setStatusMessage("");
    return perform(
      () => updateAccountDisplayName(name),
      "",
      (result) => {
        setDraft(null);
        setStatusMessage(displayNameStatusMessage(result));
      },
    );
  };
  return { name, statusMessage, busy, changeName, submit };
}

function useAccountAvatarActions() {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const [avatarStatus, setAvatarStatus] = useState("");
  const [pendingCrop, setPendingCrop] = useState<AvatarCropSource | null>(null);
  const { busy, perform } = useAsyncAction();
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (!pendingCrop) return;
    return () => URL.revokeObjectURL(pendingCrop.previewUrl);
  }, [pendingCrop]);
  const pickFile = () => fileInputRef.current?.click();
  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setAvatarStatus("");
    return perform(async () => {
      const prepared = await prepareAvatarCropSource(file);
      if (!mountedRef.current) {
        URL.revokeObjectURL(prepared.previewUrl);
        return;
      }
      setPendingCrop(prepared);
    }, "");
  };
  const remove = () => {
    setAvatarStatus("");
    return perform(
      () => removeAccountAvatar(),
      "",
      () => setAvatarStatus("アバターを削除しました"),
    );
  };
  const cancelCrop = () => setPendingCrop(null);
  const confirmCrop = (crop: AvatarCrop) => {
    if (!pendingCrop) return;
    const source = pendingCrop;
    return perform(
      () => updateAccountAvatar(source.file, crop),
      "",
      () => {
        setPendingCrop(null);
        setAvatarStatus("アバターを更新しました");
      },
    );
  };
  return {
    fileInputRef,
    triggerRef,
    avatarStatus,
    busy,
    pickFile,
    onFileChange,
    remove,
    pendingCrop,
    cancelCrop,
    confirmCrop,
  };
}

type AccountAvatarActions = ReturnType<typeof useAccountAvatarActions>;

function AccountAvatarSettings({
  avatar,
  accountId,
  currentName,
  avatarUrl,
  disabled,
}: {
  avatar: AccountAvatarActions;
  accountId: string;
  currentName: string;
  avatarUrl?: string;
  disabled: boolean;
}) {
  return (
    <>
      <div className={styles.actionsCompact}>
        <MemberAvatar
          seed={accountId || "self"}
          displayName={currentName}
          avatarUrl={avatarUrl}
          size="md"
        />
        <input
          ref={avatar.fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          aria-label="アバター画像を選択"
          hidden
          onChange={avatar.onFileChange}
          disabled={avatar.busy || disabled}
        />
        <Button
          ref={avatar.triggerRef}
          label={avatarUrl ? "アバターを変更" : "アバターを設定"}
          busy={avatar.busy}
          disabled={disabled}
          onClick={avatar.pickFile}
        />
        {avatarUrl && (
          <Button
            label="アバターを削除"
            busy={avatar.busy}
            disabled={disabled}
            onClick={avatar.remove}
          />
        )}
      </div>
      {avatar.avatarStatus && <output className={styles.success}>{avatar.avatarStatus}</output>}
      {avatar.pendingCrop && (
        <AvatarCropDialog
          key={avatar.pendingCrop.previewUrl}
          source={avatar.pendingCrop}
          busy={avatar.busy}
          finalFocus={avatar.triggerRef.current}
          onCancel={avatar.cancelCrop}
          onConfirm={avatar.confirmCrop}
        />
      )}
    </>
  );
}

function AccountDisplayNameFormInner({
  accountId,
  currentName,
  avatarUrl,
  syncStatus,
  disabled,
}: {
  accountId: string;
  currentName: string;
  avatarUrl?: string;
  syncStatus?: ProfileSyncStatus;
  disabled: boolean;
}) {
  const { name, statusMessage, busy, changeName, submit } = useAccountDisplayNameForm(currentName);
  const avatar = useAccountAvatarActions();
  const syncText = profileSyncMessage(syncStatus);
  return (
    <>
      <form onSubmit={submit}>
        <Field label="アカウント表示名">
          <input
            value={name}
            onChange={changeName}
            placeholder="例: 仕事用"
            maxLength={MAX_ACCOUNT_DISPLAY_NAME_LENGTH}
            autoComplete="off"
            spellCheck={false}
            required
            disabled={busy || disabled}
          />
        </Field>
        <Button label="表示名を保存" type="submit" busy={busy} disabled={disabled} />
        {statusMessage && <output className={styles.success}>{statusMessage}</output>}
      </form>
      <AccountAvatarSettings
        avatar={avatar}
        accountId={accountId}
        currentName={currentName}
        avatarUrl={avatarUrl}
        disabled={disabled}
      />
      {syncText && <output>{syncText}</output>}
    </>
  );
}

export function AccountDisplayNameForm({ disabled }: { disabled: boolean }) {
  const accountId = useVault((state) => state.accountId ?? "");
  const currentName = useVault((state) => state.accountDisplayName ?? "");
  const avatarUrl = useVault((state) => state.accountAvatarUrl);
  const syncStatus = useVault((state) => state.profileSyncStatus);
  return (
    <AccountDisplayNameFormInner
      key={accountId}
      accountId={accountId}
      currentName={currentName}
      avatarUrl={avatarUrl}
      syncStatus={syncStatus}
      disabled={disabled}
    />
  );
}

function useEnableSync(perform: ReturnType<typeof useAsyncAction>["perform"]) {
  const [key, setKey] = useState("");
  const [displayName, setDisplayName] = useState("");
  const changeKey: NonNullable<ComponentProps<"input">["onChange"]> = (event) =>
    setKey(event.target.value);
  const changeDisplayName = (event: ChangeEvent<HTMLInputElement>) =>
    setDisplayName(event.target.value);
  const clearFields = () => {
    setKey("");
    setDisplayName("");
  };
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    return perform(
      () => connect("register", key, undefined, displayName.trim() || undefined),
      "パスキーを登録しました",
      clearFields,
    );
  };
  return { key, displayName, changeKey, changeDisplayName, submit };
}

export function EnableSync({
  busy,
  perform,
}: {
  busy: boolean;
  perform: ReturnType<typeof useAsyncAction>["perform"];
}) {
  const { key, displayName, changeKey, changeDisplayName, submit } = useEnableSync(perform);
  return (
    <form onSubmit={submit}>
      <RecoveryKeyField required value={key} onChange={changeKey} disabled={busy} />
      <Field label="アカウント表示名（任意）">
        <input
          value={displayName}
          onChange={changeDisplayName}
          placeholder="例: 仕事用"
          maxLength={MAX_ACCOUNT_DISPLAY_NAME_LENGTH}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
        />
      </Field>
      <Button label="パスキーを設定して同期" type="submit" variant="primary" busy={busy} />
    </form>
  );
}
