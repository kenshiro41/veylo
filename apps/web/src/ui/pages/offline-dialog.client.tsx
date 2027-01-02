import { type MouseEvent, useEffect, useRef, useState } from "react";
import {
  checkOfflinePage,
  fetchOfflinePage,
  listOfflineCache,
  releaseOfflineCache,
  useVault,
} from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { type PanelFocus } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { SectionHeading } from "@/ui/primitives/section-heading.client";
import { SearchSelect } from "@/ui/primitives/select.client";
import { Modal } from "@/ui/vault-dialog.client";
import list from "@/ui/pages/page-list.module.css";
import styles from "@/ui/primitives/surface.module.css";

const labels = {
  missing: "本文が未取得です",
  partial: "添付の一部が未取得か、検証できません",
  stale: "最新化が必要です",
  ready: "この端末で利用できます",
};

function subscribeOffline(check: () => void) {
  let previous = useVault.getState();
  return useVault.subscribe((state) => {
    if (
      state.items !== previous.items ||
      state.selected !== previous.selected ||
      state.pending !== previous.pending ||
      state.unsaved !== previous.unsaved ||
      state.uncachedPages !== previous.uncachedPages ||
      state.syncStatus !== previous.syncStatus ||
      state.workspaces !== previous.workspaces ||
      state.pendingKeys !== previous.pendingKeys ||
      state.bundle !== previous.bundle
    ) {
      check();
    }
    previous = state;
  });
}

function useOfflineStatus(id: string, releasing: boolean) {
  const [status, setStatus] = useState("確認中…");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const interrupted = useRef(false);
  const checking = useRef<AbortController | null>(null);
  useEffect(() => {
    if (releasing) return;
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
          if (!signal.aborted) setStatus("保存内容を確認できません。同期後に再確認してください。");
        });
    };
    check();
    const unsubscribe = subscribeOffline(check);
    return () => {
      unsubscribe();
      checking.current?.abort();
      request.current?.abort();
      request.current = null;
    };
  }, [id, releasing]);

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
        setStatus("取得できませんでした。接続・空き容量・同期状態を確認してください。");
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

function useCacheEntries(busy: boolean, release: (ids: string[]) => void) {
  const items = useVault((state) => state.items);
  const [entries, setEntries] = useState<Awaited<ReturnType<typeof listOfflineCache>> | null>();
  useEffect(() => {
    if (busy) return;
    let controller: AbortController | undefined;
    const reload = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      listOfflineCache(signal)
        .then((result) => {
          if (!signal.aborted) setEntries(result);
          return;
        })
        .catch(() => {
          if (!signal.aborted) setEntries(null);
        });
    };
    reload();
    const unsubscribe = subscribeOffline(reload);
    return () => {
      controller?.abort();
      unsubscribe();
    };
  }, [busy]);
  const eligible = entries?.filter((entry) => !entry.reason).map((entry) => entry.id) ?? [];
  const releaseAll = () => release(eligible);
  const releaseOne = (event: MouseEvent<HTMLButtonElement>) => release([event.currentTarget.value]);
  return { entries, items, eligible, releaseAll, releaseOne };
}

function cacheSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

function CacheList({ busy, release }: { busy: boolean; release: (ids: string[]) => void }) {
  const { entries, items, eligible, releaseAll, releaseOne } = useCacheEntries(busy, release);
  const titles = new Map(items.map((item) => [item.id, item.title]));
  return (
    <>
      <SectionHeading>この端末のキャッシュ</SectionHeading>
      {entries === undefined && <output>確認中…</output>}
      {entries === null && <p role="alert">キャッシュを確認できません。開き直してください。</p>}
      {entries?.length === 0 && <output>キャッシュ済みのページはありません</output>}
      {eligible.length > 0 && (
        <>
          <p className={styles.muted}>解放した本文と添付を再取得するには接続が必要です。</p>
          <Button label="同期済みを一括解放" onClick={releaseAll} disabled={busy} />
        </>
      )}
      <ul className={list.list} aria-label="キャッシュ済みのページ">
        {entries?.map(({ id, bytes, reason }) => {
          const title = titles.get(id) || "無題";
          return (
            <li key={id} className={list.row}>
              <div>
                {title}
                <small className={styles.sectionMeta}>
                  約 {cacheSize(bytes)}
                  {reason && ` · ${reason}`}
                </small>
              </div>
              <Button
                label="解放"
                aria-label={`${title}のキャッシュを解放`}
                value={id}
                disabled={busy || !!reason}
                onClick={releaseOne}
              />
            </li>
          );
        })}
      </ul>
    </>
  );
}

function useRelease() {
  const { busy: releasing, perform } = useAsyncAction();

  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const release = (ids: string[]) =>
    perform(() => {
      request.current = new AbortController();
      return releaseOfflineCache(ids, request.current.signal);
    });
  return { release, releasing };
}
function OfflineStatus({ id }: { id: string }) {
  const { release, releasing } = useRelease();
  const { busy, status, cancel, fetchPage } = useOfflineStatus(id, releasing);
  const approved = useVault((state) => state.session?.approved);
  return (
    <>
      <output>{busy ? "取得中…" : status}</output>
      <div className={styles.actions}>
        {busy ? (
          <Button label="取得を中止" onClick={cancel} />
        ) : (
          approved && (
            <Button
              variant="primary"
              label="本文と添付を取得"
              onClick={fetchPage}
              disabled={releasing}
            />
          )
        )}
      </div>
      <CacheList busy={busy || releasing} release={release} />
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
