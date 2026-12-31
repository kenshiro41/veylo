import { MenuSeparator, Popover, PopoverDisclosure, PopoverProvider } from "@ariakit/react";
import { type RefObject, useRef } from "react";
import { add, duplicatePage, movePage, updatePage, useVault } from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { MenuDropdown, MenuItem, MenuRoot, MenuTrigger } from "@/ui/primitives/menu.client";
import { orderedPages, type Item } from "@veylo/core";
import styles from "@/ui/pages/page-tree.module.css";

function siblingTarget(pages: readonly Item[], id: string, direction: number) {
  const item = pages.find((page) => page.id === id);
  if (!item) return;
  const siblings = pages.filter((page) => page.parentId === item.parentId);
  const index = siblings.findIndex((page) => page.id === id) + direction;
  return siblings[index];
}

export function moveSibling(id: string, direction: number) {
  const target = siblingTarget(orderedPages(useVault.getState().items), id, direction);
  if (target) {
    run(() => movePage(id, target.id, direction < 0 ? "before" : "after"));
  }
}

function usePageOrderControls(id: string) {
  const up = () => moveSibling(id, -1);
  const down = () => moveSibling(id, 1);
  return { up, down };
}

export function PageOrderMenu({
  id,
  hasPrev,
  hasNext,
}: {
  id: string;
  hasPrev: boolean;
  hasNext: boolean;
}) {
  const { up, down } = usePageOrderControls(id);
  return (
    <PopoverProvider placement="bottom-end">
      <PopoverDisclosure
        render={<IconButton name="order" size="sm" label="選択ページの並べ替え" />}
      />
      <Popover
        aria-label="選択ページの並べ替え"
        className={styles.orderPopup}
        portal={false}
        fixed
        gutter={4}
        unmountOnHide
      >
        <div className={styles.orderActions}>
          <Button size="sm" label="上へ移動" aria-disabled={!hasPrev} onClick={up} />
          <Button size="sm" label="下へ移動" aria-disabled={!hasNext} onClick={down} />
        </div>
      </Popover>
    </PopoverProvider>
  );
}

type PageTreeRowMenuProps = {
  item: Item;
  title: string;
  titleId: string;
  current: boolean;
  uncached: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  onDelete: (item: Item, origin: HTMLButtonElement) => void;
};

function usePageTreeRowMenuActions({
  item,
  current,
  uncached,
  onDelete,
  triggerRef,
}: Pick<PageTreeRowMenuProps, "item" | "current" | "uncached" | "onDelete"> & {
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const createChild = () => {
    run(() => add(item.id));
  };
  const toggleFavorite = () => {
    if (uncached) return;
    run(() => updatePage(item.id, (page) => ({ favorite: !page.favorite })));
  };
  const toggleLock = () => {
    if (uncached) return;
    if (!item.locked && current) window.dispatchEvent(new Event("veylo:flush"));
    run(() => updatePage(item.id, (page) => ({ locked: !page.locked })));
  };
  const duplicate = () => {
    run(() => duplicatePage(item.id));
  };
  const requestDelete = () => {
    if (item.locked) return;
    const origin = triggerRef.current;
    if (origin) onDelete(item, origin);
  };
  return { createChild, toggleFavorite, toggleLock, duplicate, requestDelete };
}

export function PageTreeRowMenu({
  item,
  title,
  titleId,
  current,
  uncached,
  open,
  setOpen,
  onDelete,
}: PageTreeRowMenuProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuLabel = `${title}の操作メニュー`;
  const { createChild, toggleFavorite, toggleLock, duplicate, requestDelete } =
    usePageTreeRowMenuActions({ item, current, uncached, onDelete, triggerRef });
  const triggerButton = (
    <IconButton
      name="moreHorizontal"
      size="sm"
      label="ページ操作メニュー"
      aria-describedby={titleId}
      active={open}
      className={styles.menuTrigger}
      data-testid="page-row-menu-trigger"
    />
  );

  return (
    <MenuRoot open={open} setOpen={setOpen} placement="bottom-end">
      <MenuTrigger ref={triggerRef} render={triggerButton} />
      <MenuDropdown
        aria-label={menuLabel}
        className={styles.rowMenu}
        portal={false}
        fixed
        gutter={4}
        shift={8}
        unmountOnHide
      >
        <MenuItem className={styles.rowMenuItem} onClick={createChild}>
          <Icon name="plus" size={14} />
          <span>子ページを作成</span>
        </MenuItem>
        <MenuItem
          className={styles.rowMenuItem}
          disabled={uncached}
          accessibleWhenDisabled
          onClick={toggleFavorite}
        >
          <Icon name="star" size={14} />
          <span>{item.favorite ? "お気に入りから外す" : "お気に入りに追加"}</span>
        </MenuItem>
        <MenuItem
          className={styles.rowMenuItem}
          disabled={uncached}
          accessibleWhenDisabled
          onClick={toggleLock}
        >
          <Icon name={item.locked ? "unlock" : "lock"} size={14} />
          <span>{item.locked ? "ページのロックを解除" : "ページをロック"}</span>
        </MenuItem>
        <MenuItem className={styles.rowMenuItem} onClick={duplicate}>
          <Icon name="copy" size={14} />
          <span>複製</span>
        </MenuItem>
        <MenuSeparator className={styles.rowMenuSeparator} />
        <MenuItem
          className={`${styles.rowMenuItem} ${styles.rowMenuItemDanger}`}
          disabled={item.locked}
          accessibleWhenDisabled
          onClick={requestDelete}
        >
          <Icon name="trash" size={14} />
          <span>ゴミ箱へ移動</span>
        </MenuItem>
      </MenuDropdown>
    </MenuRoot>
  );
}
