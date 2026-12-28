import { useEffect, useRef, useState } from "react";
import { checkOfflinePage, fetchOfflinePage, useVault } from "@/application/vault.client";
import { type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { SearchSelect } from "@/ui/primitives/select.client";
import { Modal } from "@/ui/vault-dialog.client";
import styles from "@/ui/primitives/surface.module.css";

const labels = {
  missing: "本文が未取得です",
  partial: "添付の一部が未取得か、検証できません",
  stale: "最新化が必要です",
  ready: "この端末で利用可能",
};

function useOfflineStatus(id: string) {
  const [status, setStatus] = useState("確認中…");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const interrupted = useRef(false);
  const checking = useRef<AbortController | null>(null);
  useEffect(() => {
    const check = () => {
      if (request.current || interrupted.current) return;
      checking.current?.abort();
      const controller = new AbortController();
      checking.current = controller;
      const { signal } = controller;
      setStatus("確認中…");
      checkOfflinePage(id, signal)
        .then((result) => {
          if (!signal.aborted) setStatus(labels[result]);
          return;
        })
        .catch(() => {
          if (!signal.aborted) setStatus("保存内容を確認できません。同期後に再確認してください");
        });
    };
    check();
    let previous = useVault.getState();
    const unsubscribe = useVault.subscribe((state) => {
      if (
        state.items !== previous.items ||
        state.syncStatus !== previous.syncStatus ||
        state.workspaces !== previous.workspaces ||
        state.pendingKeys !== previous.pendingKeys ||
        state.bundle !== previous.bundle
      ) {
        check();
      }
      previous = state;
    });
    return () => {
      unsubscribe();
      checking.current?.abort();
      request.current?.abort();
      request.current = null;
    };
  }, [id]);

  const fetchPage = async () => {
    if (request.current) return;
    checking.current?.abort();
    const controller = new AbortController();
    interrupted.current = false;
    request.current = controller;
    setBusy(true);
    try {
      const result = await fetchOfflinePage(id, controller.signal);
      if (!controller.signal.aborted) setStatus(labels[result]);
    } catch {
      if (!controller.signal.aborted) {
        interrupted.current = true;
        setStatus("取得できませんでした。接続・空き容量・同期状態を確認してください");
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  };
  const cancel = () => {
    interrupted.current = true;
    request.current?.abort();
    request.current = null;
    setBusy(false);
    setStatus("取得を中止しました");
  };
  return { busy, status, cancel, fetchPage };
}

function OfflineStatus({ id }: { id: string }) {
  const { busy, status, cancel, fetchPage } = useOfflineStatus(id);
  const approved = useVault((state) => state.session?.approved);
  return (
    <>
      <output>{busy ? "取得中…" : status}</output>
      <div className={styles.actions}>
        {busy ? (
          <Button label="取得を中止" onClick={cancel} />
        ) : (
          approved && <Button variant="primary" label="本文と添付を取得" onClick={fetchPage} />
        )}
      </div>
    </>
  );
}

export function OfflineDialog({
  close,
  finalFocus,
}: {
  close: () => void;
  finalFocus?: PanelFocus;
}) {
  const items = useVault((state) => state.items);
  const [target, setTarget] = useState(() => useVault.getState().selected);
  const options = items.map((item) => ({ value: item.id, label: item.title || "無題" }));
  const id = options.find((option) => option.value === target)?.value ?? options[0]?.value;
  return (
    <Modal title="オフライン利用" close={close} finalFocus={finalFocus}>
      {id ? (
        <>
          <SearchSelect
            className={styles.sectionHeadingFirst}
            label="対象ページ"
            searchLabel="対象ページを検索"
            options={options}
            value={id}
            onChange={setTarget}
          />
          <p className={styles.muted}>
            この端末で確認した版の本文と添付が対象です。子ページやリンク先は含みません。
          </p>
          <OfflineStatus key={id} id={id} />
        </>
      ) : (
        <p>対象のページがありません</p>
      )}
    </Modal>
  );
}
