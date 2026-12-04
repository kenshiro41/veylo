import { useComboboxContext } from "@ariakit/react";
import { shallow } from "@tanstack/react-store";
import { type ComponentProps, type RefObject, useRef } from "react";
import { switchWorkspace, useVault } from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { Icon } from "@/ui/primitives/icon";
import { SearchSelect } from "@/ui/primitives/select.client";
import { type Workspace } from "@veylo/shared";
import styles from "@/ui/pages/workspace-switcher.module.css";

type WorkspaceSummary = Workspace & { name: string };

const changeWorkspace = (value: string) => {
  if (value) run(() => switchWorkspace(value));
};

function workspaceScopeLabel(current: WorkspaceSummary | undefined, owner: boolean) {
  if (!current?.access) return "個人 · 自分専用";
  if (owner) return "共有 · 所有者";
  return current.role === "viewer" ? "共有 · 閲覧のみ" : "共有 · 編集可";
}

function useWorkspaceSettingsAction(
  triggerRef: RefObject<HTMLButtonElement | null>,
  openWorkspaces: (origin: HTMLButtonElement) => void,
) {
  const combobox = useComboboxContext();
  const openSettings: ComponentProps<"button">["onClick"] = (event) => {
    const origin = triggerRef.current ?? event.currentTarget;
    combobox?.hide();
    openWorkspaces(origin);
  };
  return openSettings;
}

function WorkspaceSwitcherFooter({
  scopeLabel,
  triggerRef,
  openWorkspaces,
}: {
  scopeLabel: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  openWorkspaces: (origin: HTMLButtonElement) => void;
}) {
  const openSettings = useWorkspaceSettingsAction(triggerRef, openWorkspaces);
  return (
    <div className={styles.menuFooter}>
      <span className={styles.scope}>{scopeLabel}</span>
      <button type="button" className={styles.menuAction} onClick={openSettings}>
        <Icon name="settings" size={14} />
        <span>ワークスペースの設定</span>
      </button>
    </div>
  );
}

export function WorkspaceSwitcher({
  openWorkspaces,
}: {
  openWorkspaces: (origin: HTMLButtonElement) => void;
}) {
  const state = useVault(
    (candidateState) => ({
      workspaces: candidateState.workspaces,
      workspaceId: candidateState.workspaceId,
      accountId: candidateState.bundle?.id,
    }),
    { compare: shallow },
  );
  const triggerRef = useRef<HTMLButtonElement>(null);
  const current = state.workspaces.find((workspace) => workspace.id === state.workspaceId);
  const currentName = current?.name ?? "";
  const owner = current?.ownerId === state.accountId;
  const options = state.workspaces.map((workspace) => ({
    value: workspace.id,
    label: workspace.name,
  }));
  const leading = (
    <span className={styles.mark} data-mark={currentName.slice(0, 1)} aria-hidden="true" />
  );
  const footer = (
    <WorkspaceSwitcherFooter
      scopeLabel={workspaceScopeLabel(current, owner)}
      triggerRef={triggerRef}
      openWorkspaces={openWorkspaces}
    />
  );
  return (
    <SearchSelect
      className={styles.switcher}
      label="ワークスペースを切り替え"
      searchLabel="ワークスペースを検索"
      options={options}
      value={state.workspaceId ?? ""}
      onChange={changeWorkspace}
      triggerVariant="ghost"
      triggerLeading={leading}
      triggerRef={triggerRef}
      title={currentName}
      footer={footer}
    />
  );
}
