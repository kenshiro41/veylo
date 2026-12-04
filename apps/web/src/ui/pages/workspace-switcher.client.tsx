import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopover,
  ComboboxProvider,
  ComboboxSelect,
  useComboboxStore,
} from "@ariakit/react";
import { shallow } from "@tanstack/react-store";
import { type ComponentProps, useRef, useState } from "react";
import { switchWorkspace, useVault } from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { Icon } from "@/ui/primitives/icon";
import { type Workspace } from "@veylo/shared";
import styles from "@/ui/pages/workspace-switcher.module.css";

type WorkspaceSummary = Workspace & { name: string };

const changeWorkspace = (value: string) => {
  if (value) run(() => switchWorkspace(value));
};

function matches(label: string, query: string) {
  return label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}

function workspaceScopeLabel(current: WorkspaceSummary | undefined, owner: boolean) {
  if (!current?.access) return "個人 · 自分専用";
  if (owner) return "共有 · 所有者";
  return current.role === "viewer" ? "共有 · 閲覧のみ" : "共有 · 編集可";
}

function SelectTrigger({
  role: _role,
  "aria-autocomplete": _autocomplete,
  ...props
}: ComponentProps<"button">) {
  return <button {...props} type="button" />;
}

function useSearchComposition() {
  const [composing, setComposing] = useState(false);
  const startComposition = () => setComposing(true);
  const endComposition = () => setComposing(false);
  return { composing, startComposition, endComposition };
}

function useWorkspaceSwitcherModel(openWorkspaces: (origin: HTMLButtonElement) => void) {
  const state = useVault(
    (candidateState) => ({
      workspaces: candidateState.workspaces,
      workspaceId: candidateState.workspaceId,
      accountId: candidateState.bundle?.id,
    }),
    { compare: shallow },
  );
  const [query, setQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const combobox = useComboboxStore({
    resetValueOnHide: true,
    setInputValue: setQuery,
    selectedValue: state.workspaceId ?? "",
    setSelectedValue: changeWorkspace,
  });
  const current = state.workspaces.find((workspace) => workspace.id === state.workspaceId);
  const currentName = current?.name ?? "";
  const owner = current?.ownerId === state.accountId;
  const visible = state.workspaces.filter((workspace) => matches(workspace.name, query));
  const openSettings: ComponentProps<"button">["onClick"] = (event) => {
    const origin = triggerRef.current ?? event.currentTarget;
    combobox.hide();
    openWorkspaces(origin);
  };
  return {
    combobox,
    triggerRef,
    currentName,
    scopeLabel: workspaceScopeLabel(current, owner),
    visible,
    empty: visible.length ? "" : "結果が見つかりません",
    openSettings,
  };
}

export function WorkspaceSwitcher({
  openWorkspaces,
}: {
  openWorkspaces: (origin: HTMLButtonElement) => void;
}) {
  const { combobox, triggerRef, currentName, scopeLabel, visible, empty, openSettings } =
    useWorkspaceSwitcherModel(openWorkspaces);
  const { composing, startComposition, endComposition } = useSearchComposition();
  return (
    <ComboboxProvider store={combobox}>
      <div className={styles.switcher}>
        <ComboboxSelect
          ref={triggerRef}
          render={<SelectTrigger />}
          className={styles.trigger}
          aria-label={`ワークスペースを切り替え ${currentName}`}
          title={currentName}
        >
          <span className={styles.mark} data-mark={currentName.slice(0, 1)} aria-hidden="true" />
          <span className={styles.name}>{currentName}</span>
          <span className={styles.chevron} aria-hidden="true">
            <Icon name="chevron" size={14} />
          </span>
        </ComboboxSelect>
        <ComboboxPopover
          aria-label="ワークスペースを切り替え"
          portal={false}
          fixed
          sameWidth
          gutter={4}
          unmountOnHide
          className={styles.popup}
        >
          <Combobox
            aria-label="ワークスペースを検索"
            placeholder="ワークスペースを検索"
            className={styles.search}
            autoSelect
            onCompositionStart={startComposition}
            onCompositionEnd={endComposition}
            onBlur={endComposition}
          />
          <ComboboxList aria-label="ワークスペースを切り替え" className={styles.list}>
            {visible.map((workspace) => (
              <ComboboxItem key={workspace.id} value={workspace.id} className={styles.option}>
                {workspace.name}
              </ComboboxItem>
            ))}
          </ComboboxList>
          <output className={styles.empty} aria-label="検索結果">
            {composing ? "" : empty}
          </output>
          <div className={styles.menuFooter}>
            <span className={styles.scope}>{scopeLabel}</span>
            <button type="button" className={styles.menuAction} onClick={openSettings}>
              <Icon name="settings" size={14} />
              <span>ワークスペースの設定</span>
            </button>
          </div>
        </ComboboxPopover>
      </div>
    </ComboboxProvider>
  );
}
