import { type ChangeEvent, type FocusEvent, type MouseEvent, useEffect, useState } from "react";
import { publishShare, ExternalFileError } from "@/application/pages/share-snapshot.client";
import { type VaultState } from "@/application/vault-state.client";
import { useVault } from "@/application/vault.client";
import { formatDateTime } from "@/ui/format-date-time";
import { type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Dialog } from "@/ui/primitives/dialog.client";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { api } from "@veylo/api-client";
import styles from "./document.module.css";

export function selectPersonalShareVaultId(
  state: Pick<VaultState, "session" | "bundle" | "pendingKeys">,
): string | undefined {
  if (!state.session?.approved || state.session.userId !== state.bundle?.id || state.pendingKeys) {
    return undefined;
  }
  return state.bundle.vaults.find((vault) => vault.kind === "notes")?.id;
}

export function selectShareVaultId(state: VaultState) {
  const id = selectPersonalShareVaultId(state);
  return id === state.workspaceId ? id : undefined;
}

function useShareAction() {
  const vaultId = useVault(selectShareVaultId);
  const [open, setOpen] = useState(false);
  return { vaultId, open, show: () => setOpen(true), hide: () => setOpen(false) };
}

export function ShareAction({ pageId }: { pageId: string }) {
  const { vaultId, open, show, hide } = useShareAction();
  if (!vaultId) return null;
  return (
    <>
      <IconButton name="link" size="row" label="閲覧リンクを管理" onClick={show} />
      {open && <ShareDialog vaultId={vaultId} pageId={pageId} close={hide} />}
    </>
  );
}

const offlineMessage = "オフラインです。インターネットに接続してから再試行してください。";

type Share = Awaited<ReturnType<typeof api.v1.shares.list>>[number];
export function useShareList(vaultId: string, pageId?: string) {
  const [shares, setShares] = useState<Share[]>([]);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const retry = () => {
    setBusy(true);
    setMessage("");
    setFailed(false);
  };
  useEffect(() => {
    if (failed) return;
    let active = true;
    api.v1.shares
      .list(vaultId, pageId)
      .then((rows) => {
        if (active) setShares(rows);
        return;
      })
      .catch(() => {
        if (!active) return;
        setFailed(true);
        setMessage(navigator.onLine ? "リンク一覧を取得できません。" : offlineMessage);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [vaultId, pageId, failed]);
  return {
    shares,
    setShares,
    busy,
    setBusy,
    message,
    setMessage,
    retry: failed ? retry : undefined,
  };
}

function shareErrorMessage(error: unknown) {
  if (error instanceof ExternalFileError) {
    return "外部ファイルは共有できません。ページに直接添付してください。";
  }
  if (error instanceof RangeError) return "添付を含むページの容量が上限を超えています。";
  return navigator.onLine
    ? "リンクを更新できません。同期状態とリンク一覧を確認してください。"
    : offlineMessage;
}

function useShares(vaultId: string, pageId: string) {
  const { shares, setShares, busy, setBusy, message, setMessage, retry } = useShareList(
    vaultId,
    pageId,
  );
  const [link, setLink] = useState<{ id: string; url: string }>();
  const [days, setDays] = useState("7");
  const change = async (remove?: string) => {
    setBusy(true);
    setMessage("");
    try {
      if (remove) {
        await api.v1.shares.revoke(remove);
        setShares((rows) => rows.filter((row) => row.id !== remove));
        if (link?.id === remove) setLink(undefined);
      } else {
        const createdAt = Date.now();
        const expiresAt = days ? createdAt + Number(days) * 86_400_000 : null;
        const result = await publishShare(vaultId, pageId, expiresAt);
        setLink(result);
        setShares((rows) => [{ id: result.id, pageId, createdAt, expiresAt }, ...rows]);
      }
    } catch (error) {
      setMessage(shareErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const publish = () => change();
  const revoke = (event: MouseEvent<HTMLButtonElement>) => change(event.currentTarget.value);
  const expiry = (event: ChangeEvent<HTMLSelectElement>) => setDays(event.target.value);
  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setMessage("コピーしました");
    } catch {
      setMessage("リンクを選択してコピーしてください。");
    }
  };
  return { shares, link, days, busy, message, retry, publish, revoke, expiry, copy };
}

const selectLink = (event: FocusEvent<HTMLInputElement>) => event.target.select();
export function ShareDialog({
  vaultId,
  pageId,
  close,
  finalFocus,
}: {
  vaultId: string;
  pageId: string;
  close: () => void;
  finalFocus?: PanelFocus;
}) {
  const { shares, link, days, busy, message, retry, publish, revoke, expiry, copy } = useShares(
    vaultId,
    pageId,
  );
  return (
    <Dialog title="閲覧リンクを管理" close={close} finalFocus={finalFocus}>
      <div className={styles.sharing}>
        <p>
          リンクを知る全員が、発行時のタイトル・本文・添付を閲覧できます。編集や削除は反映されません。削除前に共有を停止してください。SNS
          に共有した際のプレビューには、ページのタイトルや本文は表示されません（固定テキスト）。
        </p>
        <div>
          <label>
            有効期限{" "}
            <select disabled={busy} value={days} onChange={expiry}>
              <option value="1">1日</option>
              <option value="7">7日</option>
              <option value="30">30日</option>
              <option value="">無期限</option>
            </select>
          </label>
          <Button
            label="リンクを発行"
            variant="primary"
            disabled={busy || !!retry}
            onClick={publish}
          />
        </div>
        {link && (
          <>
            <span>鍵を含むリンクはここでのみコピーできます。</span>
            <div>
              <input aria-label="閲覧リンク" readOnly value={link.url} onFocus={selectLink} />
              <Button label="コピー" onClick={copy} />
            </div>
          </>
        )}
        {retry ? (
          <>
            <Notice variant="error">{message}</Notice>
            <Button label="再試行" onClick={retry} />
          </>
        ) : (
          message && <output>{message}</output>
        )}
        {shares.map((row) => (
          <div key={row.id}>
            <ShareDates row={row} />
            <Button
              label="共有を停止"
              variant="destructive"
              disabled={busy}
              value={row.id}
              onClick={revoke}
            />
          </div>
        ))}
      </div>
    </Dialog>
  );
}

export function ShareDates({ row }: { row: Share }) {
  return (
    <span>
      {formatDateTime(row.createdAt)} 発行 · {row.id.slice(0, 8)}
      <br />
      {row.expiresAt ? formatDateTime(row.expiresAt) + " まで" : "無期限"}
    </span>
  );
}
