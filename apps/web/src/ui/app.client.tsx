import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { Button } from "@astryxdesign/core/Button";
import { Dialog } from "@astryxdesign/core/Dialog";
import { MultiSelector } from "@astryxdesign/core/MultiSelector";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import jaJP from "@astryxdesign/core/locales/ja-JP.generated.js";
import { ResizeHandle, useResizable, percent } from "@astryxdesign/core/Resizable";
import { pixel } from "@astryxdesign/core/Resizable/utils";
import { orderedPages, type Item } from "@veylo/core";
import { deviceSchema, type Device } from "@veylo/shared";
import { request } from "@veylo/api-client";
import { version as appVersion } from "../../../../package.json";
import {
  useVault,
  initialize,
  createVault,
  openVault,
  lockVault,
  add,
  save,
  remove,
  syncNow,
  connect,
  checkApproval,
  report,
  reauthenticate,
  updatePassword,
  backup,
  restore,
  history,
  conflicts,
  resolve,
  rotate,
  disconnect,
  attachmentUrl,
  movePage,
  createWorkspace,
  renameWorkspace,
  switchWorkspace,
  inviteToWorkspace,
  joinWorkspace,
} from "../application/vault.client";
import { Icon } from "./icon";

const Editor = lazy(() => import("./editor.client"));
const NotionImportForm = lazy(() => import("./notion-import.client"));
type Panel =
  | "settings"
  | "workspaces"
  | "history"
  | "conflicts"
  | "restore"
  | "delete"
  | "import"
  | null;
const run = (action: () => Promise<unknown>) => {
  void (async () => {
    await action();
  })().catch(report);
};

function Brand() {
  return (
    <div className="brand">
      <img className="brand-mark" src="/icon.svg" alt="" width={36} height={36} />
      <span>
        veylo<span className="brand-dot">.</span>
      </span>
    </div>
  );
}
function IconButton({
  name,
  label,
  onClick,
  active = false,
}: {
  name: string;
  label: string;
  onClick: () => void;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      className={`icon-button ${active ? "active" : ""}`}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon name={name} />
    </button>
  );
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}
function SecurityIcon({ name, label }: { name: string; label: string }) {
  return (
    <Tooltip content={label} touchTrigger="tap">
      <button type="button" className="icon-button" aria-label={label}>
        <Icon name={name} size={16} />
      </button>
    </Tooltip>
  );
}
function Modal({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  return (
    <Dialog
      isOpen
      aria-label={title}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      width="min(92vw, 560px)"
      className="modal"
    >
      <div className="modal-head">
        <h2>{title}</h2>
        <IconButton name="close" label="閉じる" onClick={close} />
      </div>
      {children}
      <ErrorNotice />
    </Dialog>
  );
}
function ErrorNotice() {
  const error = useVault((s) => s.error);
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!error) return;
    // DialogのshowModal後に、トーストをその上のレイヤーへ表示する。
    const frame = requestAnimationFrame(() => notice.current?.showPopover());
    return () => cancelAnimationFrame(frame);
  }, [error]);
  return error ? (
    <div ref={notice} popover="manual" role="alert" className="error-toast">
      <Icon name="shield" />
      <span>{error}</span>
      <IconButton
        name="close"
        label="エラーを閉じる"
        onClick={() => useVault.setState({ error: "" })}
      />
    </div>
  ) : null;
}

export default function App() {
  const state = useVault();
  const [dark, setDark] = useState(() => localStorage.getItem("veylo-theme") === "dark");
  const [panel, setPanel] = useState<Panel>(null);
  const [recovery, setRecovery] = useState("");
  useEffect(() => {
    run(initialize);
  }, []);
  useEffect(() => {
    if (import.meta.env.PROD && "serviceWorker" in navigator)
      void navigator.serviceWorker.register("/sw.js").catch(report);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.mode = dark ? "dark" : "light";
    localStorage.setItem("veylo-theme", dark ? "dark" : "light");
  }, [dark]);
  useEffect(() => {
    let last = Date.now();
    const activity = () => {
      last = Date.now();
    };
    const timer = setInterval(() => {
      if (useVault.getState().phase === "open" && Date.now() - last >= 300000) run(lockVault);
    }, 5000);
    const sync = setInterval(() => run(syncNow), 30000);
    const online = () => run(syncNow);
    const locked = () => {
      setPanel(null);
      setRecovery("");
    };
    window.addEventListener("pointerdown", activity);
    window.addEventListener("keydown", activity);
    window.addEventListener("online", online);
    window.addEventListener("veylo:locked", locked);
    return () => {
      clearInterval(timer);
      clearInterval(sync);
      window.removeEventListener("pointerdown", activity);
      window.removeEventListener("keydown", activity);
      window.removeEventListener("online", online);
      window.removeEventListener("veylo:locked", locked);
    };
  }, []);
  return (
    <Theme theme={neutralTheme} mode={dark ? "dark" : "light"}>
      <div className={`app ${dark ? "dark" : ""}`}>
        {state.phase === "loading" ? (
          <div className="loading">
            <Brand />
            <span>保管庫を準備しています…</span>
          </div>
        ) : state.phase !== "open" ? (
          <Gate onCreated={setRecovery} onRestore={() => setPanel("restore")} />
        ) : (
          <Workspace
            key={state.workspaceId}
            dark={dark}
            toggleDark={() => setDark(!dark)}
            panel={setPanel}
          />
        )}
        {state.phase !== "open" && (
          <button
            className="gate-theme icon-button"
            aria-label="テーマ切り替え"
            onClick={() => setDark(!dark)}
          >
            <Icon name={dark ? "sun" : "moon"} />
          </button>
        )}
        {recovery && state.phase === "open" && (
          <Modal title="復旧キーを保管してください" close={() => setRecovery("")}>
            <p>
              マスターパスワードを忘れたときに必要です。このキーを持つ人は保管庫を解除できます。安全な場所に書き留めてください。
            </p>
            <code className="recovery-key">{recovery}</code>
            <p className="muted">この画面を閉じると、復旧キーは再表示できません。</p>
            <Button
              label="安全な場所に保管しました"
              variant="primary"
              onClick={() => setRecovery("")}
            />
          </Modal>
        )}
        {panel && <Panels panel={panel} close={() => setPanel(null)} open={setPanel} />}
        {!panel && !(recovery && state.phase === "open") && <ErrorNotice />}
      </div>
    </Theme>
  );
}

function Gate({
  onCreated,
  onRestore,
}: {
  onCreated: (key: string) => void;
  onRestore: () => void;
}) {
  const { phase, cloud, approved } = useVault();
  const creating = phase === "setup";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [recovering, setRecovering] = useState(false);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      if (creating) {
        if (password !== confirm) throw new Error("パスワードが一致しません");
        onCreated(await createVault(password));
      } else await openVault(password, recovering);
      setPassword("");
      setConfirm("");
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="gate">
      <section className="gate-story">
        <Brand />
        <div className="gate-message">
          <span className="eyebrow">A PRIVATE SPACE FOR YOUR MIND</span>
          <h1>
            あなたの大切を、
            <br />
            <em>あなただけに。</em>
          </h1>
          <p>
            ふと浮かんだアイデアも、大切な記録も。
            <br />
            安心して置いておける、静かなワークスペース。
          </p>
          <div className="vault-art" aria-hidden="true">
            <div className="art-orbit orbit-one" />
            <div className="art-orbit orbit-two" />
            <div className="art-paper">
              <span>My little corner</span>
              <div />
              <div />
              <div />
              <small>思いついたことから、ひとつずつ。</small>
            </div>
            <div className="art-lock">
              <Icon name="lock" size={38} />
            </div>
            <span className="art-leaf">✳</span>
          </div>
          <div className="gate-promises">
            <SecurityIcon name="shield" label="エンドツーエンド暗号化" />
            <span>
              <Icon name="note" /> オフラインでも、いつも通り
            </span>
          </div>
        </div>
        <small className="gate-footer">Less noise. More peace of mind.</small>
      </section>
      <section className="gate-form">
        <div className="gate-form-inner">
          <span className="small-icon">
            <Icon name={creating ? "plus" : "lock"} size={25} />
          </span>
          <h2>{creating ? "保管庫を作成" : "保管庫を解除"}</h2>
          <p>
            {creating
              ? "12文字以上のマスターパスワードを設定してください。"
              : recovering
                ? "復旧キーを入力してください。"
                : "マスターパスワードを入力してください。"}
          </p>
          <form onSubmit={submit}>
            <Field label={recovering ? "復旧キー" : "マスターパスワード"}>
              <input
                required
                type="password"
                autoComplete={creating ? "new-password" : "current-password"}
                minLength={creating ? 12 : undefined}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={creating ? "12文字以上のパスワード" : undefined}
              />
            </Field>
            {creating && (
              <Field label="マスターパスワード（確認）">
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={12}
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder="もう一度入力してください"
                />
              </Field>
            )}
            <Button
              label={creating ? "保管庫をつくる" : "保管庫を解除"}
              variant="primary"
              type="submit"
              isLoading={busy}
              width="100%"
            />
          </form>
          <p className="form-hint">
            <Icon name="lock" size={14} /> パスワードと復号済みデータは、この端末から出ません。
          </p>
          {!creating && (
            <button
              className="text-button"
              onClick={() => {
                setRecovering(!recovering);
                setPassword("");
              }}
            >
              {recovering ? "パスワードで解除する" : "復旧キーで解除する"}
            </button>
          )}
          <div className="gate-divider">
            <span>別の端末で利用していますか？</span>
          </div>
          <Button
            label={cloud && !approved ? "端末の承認を確認する" : "パスキーでログイン"}
            icon={<Icon name="key" />}
            width="100%"
            onClick={() => run(cloud && !approved ? checkApproval : () => connect("login"))}
          />
          <button className="text-button restore-link" onClick={onRestore}>
            暗号化バックアップから復元
          </button>
          {cloud && !approved && (
            <p className="notice">既存端末の「設定 → 端末管理」で、この端末を承認してください。</p>
          )}
        </div>
      </section>
    </div>
  );
}

function Workspace({
  dark,
  toggleDark,
  panel,
}: {
  dark: boolean;
  toggleDark: () => void;
  panel: (p: Panel) => void;
}) {
  const state = useVault();
  const [query, setQuery] = useState("");
  const shared = Boolean(state.workspaces.find((w) => w.id === state.workspaceId)?.access);
  const [favorites, setFavorites] = useState(false);
  const [tag, setTag] = useState("");
  const [mobile, setMobile] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [dragged, setDragged] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; placement: "before" | "after" } | null>(null);
  const sidebar = useResizable({
    defaultSize: window.innerWidth >= 1600 ? 265 : window.innerWidth <= 1190 ? 230 : 246,
    minSize: 200,
    maxSize: percent(45, { min: pixel(200) }),
    autoSaveId: "veylo-sidebar",
  });
  const selected = state.items.find((i) => i.id === state.selected);
  const pages = orderedPages(state.items);
  const tags = Array.from(new Set(pages.flatMap((i) => i.tags))).sort();
  const filtering = Boolean(query || tag || favorites);
  const hiddenByParent = (item: Item) => {
    const seen = new Set([item.id]);
    let parent = item.parentId;
    while (parent && !seen.has(parent)) {
      if (collapsed.has(parent)) return true;
      seen.add(parent);
      parent = pages.find((page) => page.id === parent)?.parentId ?? null;
    }
    return false;
  };
  const filtered = pages.filter(
    (i) =>
      (filtering || !hiddenByParent(i)) &&
      (!favorites || i.favorite) &&
      (!tag || i.tags.includes(tag)) &&
      `${i.title} ${i.tags.join(" ")} ${JSON.stringify(i.blocks)}`
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const choose = (item: Item) => {
    window.dispatchEvent(new Event("veylo:flush"));
    useVault.setState({ selected: item.id });
    setMobile(false);
  };
  useEffect(() => {
    setCollapsed((current) => {
      const next = new Set(current);
      const seen = new Set<string>();
      let parent = useVault.getState().items.find((page) => page.id === state.selected)?.parentId;
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        next.delete(parent);
        parent = useVault.getState().items.find((page) => page.id === parent)?.parentId;
      }
      return next.size === current.size ? current : next;
    });
  }, [state.selected]);
  useEffect(() => {
    const followPageLink = () => {
      const id = new URLSearchParams(location.hash.slice(1)).get("page");
      if (id && useVault.getState().items.some((item) => item.id === id)) {
        window.dispatchEvent(new Event("veylo:flush"));
        useVault.setState({ selected: id });
      }
    };
    followPageLink();
    window.addEventListener("hashchange", followPageLink);
    return () => window.removeEventListener("hashchange", followPageLink);
  }, []);
  const depth = (item: Item) => {
    let d = 0;
    let parent = item.parentId;
    const seen = new Set([item.id]);
    while (parent && d < 8 && !seen.has(parent)) {
      seen.add(parent);
      const p = pages.find((i) => i.id === parent);
      if (!p) break;
      d++;
      parent = p.parentId;
    }
    return d;
  };
  return (
    <div className="workspace" style={{ "--sidebar-width": `${sidebar.size}px` } as CSSProperties}>
      <aside className={`sidebar ${mobile ? "shown" : ""}`}>
        <div className="sidebar-header">
          <div className="sidebar-brand">
            <Brand />
            <span className="personal-label">
              {state.workspaces.find((w) => w.id === state.workspaceId)?.access
                ? "SHARED"
                : "PERSONAL"}
            </span>
          </div>
          <div className="profile">
            <span className="avatar">
              {state.workspaces.find((w) => w.id === state.workspaceId)?.name.slice(0, 1)}
            </span>
            <select
              aria-label="ワークスペースを切り替え"
              value={state.workspaceId ?? ""}
              onChange={(e) => run(() => switchWorkspace(e.target.value))}
            >
              {state.workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
            <IconButton
              name="settings"
              label="ワークスペースの設定"
              onClick={() => panel("workspaces")}
            />
          </div>
          <label className="sidebar-search">
            <Icon name="search" size={17} />
            <input
              aria-label="ページを検索"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="検索する…"
            />
            <kbd>⌕</kbd>
          </label>
        </div>
        <div className="sidebar-scroll">
          <nav className="vault-nav" aria-label="保管庫">
            <button
              className={!favorites ? "selected" : ""}
              onClick={() => {
                setFavorites(false);
                setTag("");
                setQuery("");
              }}
            >
              <Icon name="note" />
              <span>すべてのメモ</span>
              <small>{state.items.length}</small>
            </button>
            <button
              className={favorites ? "selected" : ""}
              onClick={() => setFavorites(!favorites)}
            >
              <Icon name="star" />
              <span>お気に入り</span>
            </button>
          </nav>
          <div className="sidebar-section-title">
            {favorites ? (
              <span>お気に入り</span>
            ) : (
              <SecurityIcon
                name="lock"
                label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
              />
            )}
            <div className="sidebar-section-actions">
              <IconButton
                name="download"
                label="Notionからインポート"
                onClick={() => panel("import")}
              />
              <IconButton name="plus" label="ページを追加" onClick={() => run(() => add())} />
            </div>
          </div>
          <nav className="page-tree" aria-label="ページ一覧">
            {filtered.map((item) => (
              <div
                className="page-tree-entry"
                key={item.id}
                style={{ "--page-depth": depth(item) } as CSSProperties}
              >
                <button
                  className={`page-link ${selected?.id === item.id ? "selected" : ""}`}
                  aria-current={selected?.id === item.id ? "page" : undefined}
                  draggable
                  title={`${item.title || "無題"} — ドラッグ、またはAlt＋↑↓で並べ替え`}
                  data-dragging={dragged === item.id || undefined}
                  data-drop={drop?.id === item.id ? drop.placement : undefined}
                  onDragStart={(event) => {
                    window.dispatchEvent(new Event("veylo:flush"));
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("application/x-veylo-page", item.id);
                    setDragged(item.id);
                  }}
                  onDragOver={(event) => {
                    if (
                      !dragged ||
                      dragged === item.id ||
                      pages.find((page) => page.id === dragged)?.parentId !== item.parentId
                    )
                      return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    const rect = event.currentTarget.getBoundingClientRect();
                    setDrop({
                      id: item.id,
                      placement: event.clientY < rect.y + rect.height / 2 ? "before" : "after",
                    });
                  }}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                      setDrop((current) => (current?.id === item.id ? null : current));
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const id = event.dataTransfer.getData("application/x-veylo-page");
                    if (id === dragged && drop?.id === item.id)
                      run(() => movePage(id, item.id, drop.placement));
                    setDragged(null);
                    setDrop(null);
                  }}
                  onDragEnd={() => {
                    setDragged(null);
                    setDrop(null);
                  }}
                  onKeyDown={(event) => {
                    if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
                    event.preventDefault();
                    const siblings = pages.filter((page) => page.parentId === item.parentId);
                    const direction = event.key === "ArrowUp" ? -1 : 1;
                    const target =
                      siblings[siblings.findIndex((page) => page.id === item.id) + direction];
                    if (target)
                      run(() => movePage(item.id, target.id, direction < 0 ? "before" : "after"));
                  }}
                  onClick={() => choose(item)}
                >
                  <span className="page-icon">{item.icon}</span>
                  <span>{item.title || "無題"}</span>
                  {item.favorite && <Icon name="star" size={12} />}
                </button>
                {!filtering && pages.some((page) => page.parentId === item.id) && (
                  <button
                    className={`page-toggle ${collapsed.has(item.id) ? "" : "expanded"}`}
                    aria-label={`${item.title || "無題"}の子ページを${collapsed.has(item.id) ? "展開" : "折りたたむ"}`}
                    aria-expanded={!collapsed.has(item.id)}
                    onClick={() =>
                      setCollapsed((current) => {
                        const next = new Set(current);
                        if (next.has(item.id)) next.delete(item.id);
                        else next.add(item.id);
                        return next;
                      })
                    }
                  >
                    <Icon name="chevron" size={12} />
                  </button>
                )}
              </div>
            ))}
            {!filtered.length && (
              <p className="sidebar-empty">
                {query ? "見つかりませんでした" : "まだページがありません"}
              </p>
            )}
          </nav>
          <button className="new-page" onClick={() => run(() => add())}>
            <Icon name="plus" size={16} />
            新しいページ
          </button>
        </div>
        {tags.length > 0 && (
          <>
            <div className="sidebar-section-title">
              <span>タグ</span>
              {tag && (
                <button className="text-button" onClick={() => setTag("")}>
                  解除
                </button>
              )}
            </div>
            <div className="sidebar-tags">
              {tags.map((t) => (
                <button
                  key={t}
                  className={tag === t ? "selected" : ""}
                  onClick={() => setTag(tag === t ? "" : t)}
                >
                  <span>#</span>
                  {t}
                </button>
              ))}
            </div>
          </>
        )}
        <div className="sidebar-bottom">
          <button onClick={() => panel("settings")}>
            <Icon name="settings" />
            設定とセキュリティ
          </button>
          <button onClick={() => run(lockVault)}>
            <Icon name="lock" />
            保管庫をロック
          </button>
          <div className="sidebar-foot">
            <span>
              <i />
              {state.cloud ? "クラウド接続中" : "この端末に保存"}
            </span>
            <small>Veylo 1.0</small>
          </div>
        </div>
        <ResizeHandle
          position="overlay"
          resizable={sidebar}
          className="sidebar-resize"
          label="サイドバーの幅を変更"
          isAlwaysVisible={false}
        />
      </aside>
      {mobile && (
        <button
          className="sidebar-backdrop"
          aria-label="メニューを閉じる"
          onClick={() => setMobile(false)}
        />
      )}
      <main
        className="main"
        onClickCapture={(event) => {
          const anchor = (event.target as Element).closest<HTMLAnchorElement>("a[href]");
          const target = anchor && new URL(anchor.href, location.href);
          if (!target || target.origin !== location.origin || target.pathname !== location.pathname)
            return;
          const match = /^#(page|file)=([0-9a-f-]{36})$/.exec(target.hash);
          if (!match) return;
          event.preventDefault();
          event.stopPropagation();
          if (match[1] === "page") {
            const item = pages.find((item) => item.id === match[2]);
            if (item) {
              choose(item);
              window.history.replaceState(window.history.state, "", target.hash);
            } else report(new Error("リンク先のページが見つかりません"));
          } else
            run(async () => {
              const url = await attachmentUrl(`veylo-file:${match[2]}`);
              const download = document.createElement("a");
              download.href = url;
              download.download = anchor?.textContent || "添付ファイル";
              download.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            });
        }}
      >
        <header className="topbar">
          <div className="breadcrumbs">
            <span className="mobile-menu">
              <IconButton name="menu" label="メニュー" onClick={() => setMobile(!mobile)} />
            </span>
            <SecurityIcon
              name="lock"
              label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
            />
            <Icon name="chevron" size={13} />
            <span className="breadcrumb-current">{selected?.title || "ワークスペース"}</span>
          </div>
          <div className="topbar-actions">
            <button className="sync-button" onClick={() => run(syncNow)}>
              <Icon name={state.pending ? "sync" : "check"} size={14} />
              <span>
                {!navigator.onLine
                  ? "オフライン"
                  : state.pending
                    ? `${state.pending}件の未同期`
                    : state.syncStatus}
              </span>
            </button>
            {state.conflicts > 0 && (
              <button className="conflict-chip" onClick={() => panel("conflicts")}>
                {state.conflicts}件の競合
              </button>
            )}
            <span className="topbar-divider" />
            <IconButton name={dark ? "sun" : "moon"} label="テーマ切り替え" onClick={toggleDark} />
            <IconButton name="lock" label="ロック" onClick={() => run(lockVault)} />
          </div>
        </header>
        {selected ? (
          <article className="document">
            <div className="document-topline">
              <div>
                <IconButton
                  name="star"
                  label="お気に入りに切り替え"
                  active={selected.favorite}
                  onClick={() => run(() => save({ ...selected, favorite: !selected.favorite }))}
                />
                <IconButton name="history" label="変更履歴" onClick={() => panel("history")} />
                <IconButton name="trash" label="削除" onClick={() => panel("delete")} />
              </div>
            </div>
            <div className="document-icon">
              <button
                aria-label="ページアイコンを変更"
                onClick={() => {
                  const icons = ["📄", "🌿", "💡", "📚", "☕", "✦"];
                  run(() =>
                    save({
                      ...selected,
                      icon: icons[(icons.indexOf(selected.icon) + 1) % icons.length],
                    }),
                  );
                }}
              >
                {selected.icon}
              </button>
            </div>
            <input
              className="page-title"
              aria-label="ページタイトル"
              value={selected.title}
              maxLength={300}
              placeholder="無題のページ"
              onChange={(e) => run(() => save({ ...selected, title: e.target.value }))}
            />
            <div className="document-meta">
              <SecurityIcon
                name="lock"
                label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
              />
              <SecurityIcon name="shield" label="エンドツーエンド暗号化" />
            </div>
            <div className="document-properties">
              <div className="property-row">
                <span className="property-label">＃ タグ</span>
                <InternationalizationProvider
                  locale="ja-JP"
                  messages={{ "ja-JP": jaJP }}
                  overrides={{
                    "ja-JP": {
                      "@astryx.multiSelector.searchOptions": "タグを検索",
                      "@astryx.multiSelector.createOption": "「{query}」を追加",
                      "@astryx.multiSelector.optionCreated": "{label}を追加しました",
                    },
                  }}
                >
                  <MultiSelector
                    key={selected.id}
                    label="タグ"
                    isLabelHidden
                    containerClassName="tags-select"
                    size="sm"
                    options={tags}
                    value={selected.tags}
                    triggerDisplay="labels"
                    placeholder="タグを選択・追加"
                    hasSearch
                    hasCreate
                    searchPlaceholder="検索・新規追加（カンマ区切り可）"
                    onChange={(values, change) => {
                      const tags =
                        change?.type === "create"
                          ? Array.from(
                              new Set([
                                ...selected.tags,
                                ...change.query
                                  .split(",")
                                  .map((s) => s.trim())
                                  .filter(Boolean),
                              ]),
                            )
                          : values;
                      run(() => save({ ...selected, tags }));
                    }}
                  />
                </InternationalizationProvider>
              </div>
              <div className="property-row">
                <span className="property-label">
                  <Icon name="note" size={13} />
                  親ページ
                </span>
                <select
                  aria-label="親ページ"
                  value={selected.parentId ?? ""}
                  onChange={(e) =>
                    run(() => save({ ...selected, parentId: e.target.value || null }))
                  }
                >
                  <option value="">親ページなし</option>
                  {pages
                    .filter((i) => i.id !== selected.id)
                    .map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.title}
                      </option>
                    ))}
                </select>
              </div>
            </div>
            <div className="document-rule" />
            <Suspense fallback={<p className="muted">エディタを開いています…</p>}>
              <Editor key={selected.id} item={selected} dark={dark} />
            </Suspense>
            <div className="document-footer">
              <Icon name="lock" size={12} />
              <span>変更は暗号化して自動保存されます</span>
              <span className="footer-shortcut">/ でブロックを追加</span>
            </div>
          </article>
        ) : (
          <div className="empty-state">
            <span>✳</span>
            <h1>ページがありません</h1>
            <p>ページを作成してメモを追加できます。</p>
            <Button
              label="ページを作成"
              variant="primary"
              icon={<Icon name="plus" />}
              onClick={() => run(() => add())}
            />
          </div>
        )}
      </main>
    </div>
  );
}

function Panels({
  panel,
  close,
  open,
}: {
  panel: Exclude<Panel, null>;
  close: () => void;
  open: (panel: Panel) => void;
}) {
  const state = useVault();
  const item = state.items.find((i) => i.id === state.selected);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [password, setPassword] = useState("");
  const [next, setNext] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [file, setFile] = useState<File>();
  const [deviceList, setDevices] = useState<Device[]>([]);
  const [sessionCount, setSessionCount] = useState(0);
  const [revisions, setRevisions] = useState<Awaited<ReturnType<typeof history>>>([]);
  const [conflictList, setConflicts] = useState<Awaited<ReturnType<typeof conflicts>>>([]);
  const [section, setSection] = useState(panel === "workspaces" ? "workspaces" : "general");
  const [recoveryKey, setRecoveryKey] = useState("");
  const perform = async (action: () => Promise<unknown>, success = "") => {
    setBusy(true);
    try {
      await action();
      setMessage(success);
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  };
  const loadDevices = async () => {
    const list = await request<unknown[]>("/devices");
    setDevices(list.map((d) => deviceSchema.parse(d)));
    const sessions = await request<unknown[]>("/sessions");
    setSessionCount(sessions.length);
  };
  useEffect(() => {
    if (panel === "history" && item) run(async () => setRevisions(await history(item.id)));
    if (panel === "conflicts") run(async () => setConflicts(await conflicts()));
    if ((panel === "settings" || panel === "workspaces") && state.cloud && state.approved)
      run(loadDevices);
  }, [panel, state.cloud, state.approved]);
  if (panel === "import")
    return (
      <Modal title="Notionからインポート" close={close}>
        <Suspense fallback={<p>読み込んでいます…</p>}>
          <NotionImportForm close={close} />
        </Suspense>
      </Modal>
    );
  if (panel === "delete")
    return (
      <Modal title="このページを削除しますか？" close={close}>
        <p>削除は端末間で同期されます。暗号化された変更履歴は保持されます。</p>
        <div className="modal-actions">
          <Button label="キャンセル" onClick={close} />
          <Button
            label="削除する"
            variant="destructive"
            isLoading={busy}
            onClick={() =>
              void perform(async () => {
                if (item) await remove(item);
                close();
              })
            }
          />
        </div>
      </Modal>
    );
  if (panel === "history")
    return (
      <Modal title="変更履歴" close={close}>
        <p>暗号化して保存された、このページの過去のバージョンです。</p>
        <div className="history-list">
          {revisions.map((r) => (
            <div key={r.id}>
              <div>
                <strong>{r.item.title}</strong>
                <small>{new Date(r.date).toLocaleString("ja-JP")}</small>
              </div>
              <Button
                label="復元"
                size="sm"
                onClick={() =>
                  void perform(async () => {
                    await save(r.item);
                    close();
                  })
                }
              />
            </div>
          ))}
          {!revisions.length && <p>履歴を読み込んでいます…</p>}
        </div>
      </Modal>
    );
  if (panel === "conflicts")
    return (
      <Modal title="編集内容を確認" close={close}>
        <p>複数の端末で同じページが編集されました。残す内容を選択してください。</p>
        {conflictList.map((c) => (
          <div className="conflict-card" key={c.id}>
            <h3>{c.localItem.title}</h3>
            <div className="conflict-preview">
              <div>
                <strong>この端末</strong>
                <p>{c.localItem.title}</p>
                <pre>{JSON.stringify(c.localItem.blocks, null, 2).slice(0, 1000)}</pre>
              </div>
              <div>
                <strong>別の端末</strong>
                <p>{c.remoteItem.title}</p>
                <pre>{JSON.stringify(c.remoteItem.blocks, null, 2).slice(0, 1000)}</pre>
              </div>
            </div>
            <div className="modal-actions">
              {(["local", "remote", "both"] as const).map((choice, i) => (
                <Button
                  key={choice}
                  label={["この端末を残す", "別の端末を残す", "両方を残す"][i]}
                  size="sm"
                  onClick={() =>
                    void perform(async () => {
                      await resolve(c.id, choice);
                      setConflicts(await conflicts());
                    })
                  }
                />
              ))}
            </div>
          </div>
        ))}
      </Modal>
    );
  if (panel === "restore")
    return (
      <Modal title="暗号化バックアップから復元" close={close}>
        <p>
          バックアップを検証し、まだ存在しないアイテムを追加します。現在の編集内容は保持されます。
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void perform(async () => {
              if (!file) throw new Error("ファイルを選択してください");
              if (file.size > 64 * 1024 * 1024) throw new Error("バックアップは64MBまでです");
              await restore(await file.text(), password, recovery);
              close();
            });
          }}
        >
          <Field label="バックアップファイル">
            <input
              type="file"
              accept=".json,.veylo"
              required
              onChange={(e) => setFile(e.target.files?.[0])}
            />
          </Field>
          <Field label={recovery ? "復旧キー" : "マスターパスワード"}>
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={recovery}
              onChange={(e) => setRecovery(e.target.checked)}
            />
            復旧キーを使う
          </label>
          <Button label="検証して復元" type="submit" variant="primary" isLoading={busy} />
        </form>
      </Modal>
    );
  const cloudContent = (
    <>
      <div className="settings-banner">
        <Icon name="cloud" size={28} />
        <div>
          <h3>端末間同期</h3>
          <p>メモを暗号化して同期します。マスターパスワードは送信しません。</p>
        </div>
      </div>
      {!state.cloud ? (
        <div className="modal-actions">
          <Button
            label="パスキーを登録して同期"
            variant="primary"
            isLoading={busy}
            onClick={() => void perform(() => connect("register"), "パスキーを登録しました")}
          />
          <Button label="パスキーでログイン" onClick={() => void perform(() => connect("login"))} />
        </div>
      ) : !state.approved ? (
        <>
          <p className="notice">既存の端末からこのブラウザを承認してください。</p>
          <Button label="承認状態を確認" onClick={() => void perform(checkApproval)} />
        </>
      ) : (
        <>
          <div className="modal-actions">
            <Button
              label="今すぐ同期"
              icon={<Icon name="sync" />}
              onClick={() => void perform(syncNow, "同期を実行しました")}
            />
            <Button
              label="セッションを終了"
              onClick={() =>
                void perform(async () => {
                  await disconnect();
                  close();
                })
              }
            />
          </div>
          <h3 className="settings-heading">
            登録端末 <small>{sessionCount}個の有効なセッション</small>
          </h3>
          {deviceList.map((d) => (
            <div className="device-row" key={d.id}>
              <span className="device-icon">
                <Icon name="shield" />
              </span>
              <div>
                <strong>{d.name}</strong>
                <small>
                  {d.id.slice(0, 8)} ·{" "}
                  {d.status === "approved"
                    ? "承認済み"
                    : d.status === "pending"
                      ? "承認待ち"
                      : "失効済み"}
                </small>
              </div>
              {d.status !== "revoked" && (
                <Button
                  label={d.status === "pending" ? "承認" : "失効"}
                  size="sm"
                  onClick={() =>
                    void perform(async () => {
                      await reauthenticate();
                      await request(
                        `/devices/${d.id}/${d.status === "pending" ? "approve" : "revoke"}`,
                        {},
                      );
                      await loadDevices();
                    }, "端末を更新しました")
                  }
                />
              )}
            </div>
          ))}
        </>
      )}
      {message && (
        <p role="status" className="success">
          {message}
        </p>
      )}
    </>
  );
  return (
    <Modal title="設定とセキュリティ" close={close}>
      <div className="settings-tabs">
        {[
          ["general", "保管庫"],
          ["workspaces", "ワークスペース"],
          ["security", "鍵と復旧"],
          ["devices", "端末管理"],
        ].map(([id, label]) => (
          <button
            key={id}
            className={section === id ? "selected" : ""}
            onClick={() => {
              setSection(id);
              setPassword("");
              setNext("");
              setMessage("");
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {section === "workspaces" ? (
        <WorkspaceSettings devices={() => setSection("devices")} />
      ) : section === "devices" ? (
        cloudContent
      ) : section === "general" ? (
        <>
          <div className="settings-banner">
            <Icon name="shield" size={28} />
            <div>
              <h3>自動ロック</h3>
              <p>5分間操作がないと、保管庫は自動でロックされます。</p>
            </div>
          </div>
          <h3 className="settings-heading">インポート</h3>
          <Button label="Notionからインポート" onClick={() => open("import")} />
          <h3 className="settings-heading">暗号化バックアップ</h3>
          <p>定期的に書き出して、安全な場所に保管してください。</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void perform(async () => {
                const text = await backup(password);
                const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
                const a = document.createElement("a");
                a.href = url;
                a.download = `veylo-${new Date().toISOString().slice(0, 10)}.veylo`;
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                setPassword("");
              }, "暗号化バックアップを保存しました");
            }}
          >
            <Field label="マスターパスワードで確認">
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
            <Button
              label="バックアップを書き出す"
              icon={<Icon name="download" />}
              type="submit"
              isLoading={busy}
            />
          </form>
          {message && (
            <p role="status" className="success">
              {message}
            </p>
          )}
          <p>Veylo {appVersion}</p>
        </>
      ) : (
        <>
          <h3 className="settings-heading">マスターパスワードの変更</h3>
          <p>復旧キーを使って、新しいパスワードを設定することもできます。</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void perform(async () => {
                await updatePassword(password, next, recovery);
                setPassword("");
                setNext("");
              }, "パスワードを変更しました");
            }}
          >
            <Field label={recovery ? "復旧キー" : "現在のマスターパスワード"}>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={recovery}
                onChange={(e) => setRecovery(e.target.checked)}
              />
              復旧キーで変更する
            </label>
            <Field label="新しいマスターパスワード（12文字以上）">
              <input
                type="password"
                required
                minLength={12}
                value={next}
                onChange={(e) => setNext(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
            <Button label="パスワードを変更" variant="primary" type="submit" isLoading={busy} />
          </form>
          <div className="document-rule" />
          <h3 className="settings-heading">個人保管庫の鍵をローテーション</h3>
          <p>新しい鍵で再暗号化します。変更履歴のために過去の鍵は保持します。</p>
          <Field label="マスターパスワード">
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <Field label="復旧キー">
            <input
              type="password"
              value={recoveryKey}
              onChange={(e) => setRecoveryKey(e.target.value)}
            />
          </Field>
          <div className="modal-actions">
            {state.bundle?.vaults
              .filter((v) => v.kind === "notes")
              .map((v) => (
                <Button
                  key={v.id}
                  label="メモの鍵を更新"
                  isLoading={busy}
                  onClick={() =>
                    void perform(async () => {
                      await rotate(v.id, password, recoveryKey);
                      setPassword("");
                      setRecoveryKey("");
                    }, "鍵を更新しました")
                  }
                />
              ))}
          </div>
          {message && (
            <p role="status" className="success">
              {message}
            </p>
          )}
        </>
      )}
    </Modal>
  );
}

function WorkspaceSettings({ devices }: { devices: () => void }) {
  const state = useVault();
  const current = state.workspaces.find((w) => w.id === state.workspaceId);
  const [name, setName] = useState(current?.name ?? "");
  const [newName, setNewName] = useState("");
  const [code, setCode] = useState("");
  const [invitation, setInvitation] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const owner = current?.ownerId === state.bundle?.id;
  const connected = state.cloud && state.approved;
  useEffect(() => {
    setName(current?.name ?? "");
    setInvitation("");
    setMessage("");
  }, [current?.id, current?.name]);
  const perform = async (action: () => Promise<unknown>, success: string) => {
    setBusy(true);
    setMessage("");
    try {
      await action();
      setMessage(success);
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <h3 className="settings-heading">現在のワークスペース</h3>
      <p>
        {current?.access
          ? owner
            ? "共有ワークスペース · 所有者"
            : "共有ワークスペース · メンバー"
          : "個人ワークスペース · 自分専用"}
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void perform(() => renameWorkspace(name), "名前を変更しました");
        }}
      >
        <Field label="ワークスペース名">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={100}
            disabled={!owner || busy}
          />
        </Field>
        {owner ? (
          <Button label="名前を保存" type="submit" isLoading={busy} />
        ) : (
          <p className="muted">名前は所有者が変更できます。</p>
        )}
      </form>
      {!connected && (
        <div className="notice">
          <p>作成・招待・参加には、パスキーでのログインと端末の承認が必要です。</p>
          <Button label="端末管理を開く" onClick={devices} />
        </div>
      )}
      <h3 className="settings-heading">ワークスペースを作成</h3>
      <p>ワークスペースごとにメモを分けられます。作成後に他の人を招待できます。</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void perform(async () => {
            await createWorkspace(newName);
            setNewName("");
          }, "ワークスペースを作成しました");
        }}
      >
        <Field label="新しいワークスペース名">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            required
            maxLength={100}
            disabled={busy}
          />
        </Field>
        <Button
          label="ワークスペースを作成"
          type="submit"
          variant="primary"
          isLoading={busy}
          isDisabled={!connected}
        />
      </form>
      {current?.access && owner && (
        <>
          <h3 className="settings-heading">メンバーを招待</h3>
          <p>
            参加者はこのワークスペースのすべてのメモを閲覧・編集できます。招待コードは7日間有効で、1回だけ使えます。
          </p>
          <Button
            label="招待コードを発行"
            isLoading={busy}
            isDisabled={!connected}
            onClick={() =>
              void perform(async () => {
                setInvitation(await inviteToWorkspace());
              }, "招待コードを発行しました")
            }
          />
          {invitation && (
            <>
              <Field label="招待コード">
                <textarea value={invitation} readOnly rows={3} />
              </Field>
              <Button
                label="招待コードをコピー"
                onClick={() =>
                  void perform(
                    () => navigator.clipboard.writeText(invitation),
                    "招待コードをコピーしました",
                  )
                }
              />
              <p className="muted">
                参加してほしい相手に、このコードを安全な方法で伝えてください。
              </p>
            </>
          )}
        </>
      )}
      <h3 className="settings-heading">ワークスペースに参加</h3>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void perform(async () => {
            await joinWorkspace(code);
            setCode("");
          }, "ワークスペースに参加しました");
        }}
      >
        <Field label="受け取った招待コード">
          <textarea
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
            rows={3}
            disabled={busy}
          />
        </Field>
        <Button
          label="ワークスペースに参加"
          type="submit"
          isLoading={busy}
          isDisabled={!connected}
        />
      </form>
      {message && (
        <p role="status" className="success">
          {message}
        </p>
      )}
    </>
  );
}
