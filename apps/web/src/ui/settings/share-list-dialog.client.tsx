import { type ChangeEvent, type MouseEvent, useState } from "react";
import { buildPageTitleLookup } from "@/application/pages/page-search.client";
import { useVault } from "@/application/vault.client";
import { selectShareVaultId, ShareDates, useShareList } from "@/ui/editor/share-dialog.client";
import { displayPageTitle, type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { Modal } from "@/ui/vault-dialog.client";
import { api } from "@veylo/api-client";
import list from "@/ui/pages/page-list.module.css";

type DialogProps = { close: () => void; finalFocus?: PanelFocus };

export function ShareListDialog(props: DialogProps) {
  const vaultId = useVault(selectShareVaultId);
  if (!vaultId) return null;
  return <ShareList key={vaultId} vaultId={vaultId} {...props} />;
}

function useShareManagement(vaultId: string, close: () => void) {
  const { shares, setShares, busy, setBusy, message, setMessage, retry } = useShareList(vaultId);
  const [selected, setSelected] = useState<string[]>([]);
  const titles = useVault((state) => buildPageTitleLookup(state.items));
  const visit = (event: MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.value;
    window.dispatchEvent(new Event("veylo:flush"));
    useVault.setState({ selected: id });
    close();
  };
  const toggle = (event: ChangeEvent<HTMLInputElement>) => {
    const id = event.currentTarget.value;
    setSelected((ids) => (ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id]));
  };
  const stop = async (event: MouseEvent<HTMLButtonElement>) => {
    const ids = event.currentTarget.value ? [event.currentTarget.value] : selected;
    setBusy(true);
    setMessage("");
    try {
      for (const id of ids) {
        const state = useVault.getState();
        if (state.phase !== "open" || selectShareVaultId(state) !== vaultId) return;
        await api.v1.shares.revoke(id);
        setShares((rows) => rows.filter((row) => row.id !== id));
        setSelected((values) => values.filter((value) => value !== id));
      }
    } catch {
      setMessage("停止できなかったリンクがあります。一覧を開き直して確認してください。");
    } finally {
      setBusy(false);
    }
  };
  return { shares, busy, message, retry, selected, titles, visit, toggle, stop };
}

function ShareList({ vaultId, close, finalFocus }: DialogProps & { vaultId: string }) {
  const { shares, busy, message, retry, selected, titles, visit, toggle, stop } =
    useShareManagement(vaultId, close);
  return (
    <Modal
      title="発行済みの閲覧リンク"
      close={close}
      finalFocus={finalFocus}
      dismissible={!busy || !shares.length}
    >
      {message && <Notice variant="error">{message}</Notice>}
      {retry && <Button label="再試行" onClick={retry} />}
      {!message && !shares.length && (
        <Notice>{busy ? "読み込んでいます…" : "有効な閲覧リンクはありません。"}</Notice>
      )}
      {selected.length > 0 && (
        <Button
          label={`選択した${selected.length}件の共有を停止`}
          variant="destructive"
          disabled={busy}
          onClick={stop}
        />
      )}
      <ul className={list.list}>
        {shares.map((row) => {
          const title = titles.get(row.pageId);
          return (
            <li className={list.row} key={row.id}>
              <div>
                {title === undefined ? (
                  "削除済み・未同期のページ"
                ) : (
                  <Button
                    label={displayPageTitle(title)}
                    value={row.pageId}
                    onClick={visit}
                    disabled={busy}
                  />
                )}
                <small>
                  <label>
                    {(shares.length > 1 || selected.length > 0) && (
                      <input
                        type="checkbox"
                        checked={selected.includes(row.id)}
                        disabled={busy}
                        value={row.id}
                        onChange={toggle}
                      />
                    )}
                    <ShareDates row={row} />
                  </label>
                </small>
              </div>
              <Button
                label="共有を停止"
                variant="destructive"
                disabled={busy}
                value={row.id}
                onClick={stop}
              />
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}
