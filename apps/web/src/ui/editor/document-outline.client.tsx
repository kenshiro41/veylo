import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useEffect,
  useRef,
} from "react";
import { formatOutlineHeadingLabel, type OutlineHeadingEntry } from "@/ui/editor/document-outline";
import { keepOutlineItemVisible } from "@/ui/editor/document-outline-dom.client";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/editor/document-outline.module.css";

export type DocumentOutlinePanelProps = {
  headings: readonly OutlineHeadingEntry[];
  activeId: string | null;
  onSelect: (headingId: string) => void;
  onClose: (restoreFocus?: boolean) => void;
  floating?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
};

function focusHeadingButton(list: HTMLOListElement, index: number): void {
  const buttons = list.querySelectorAll<HTMLButtonElement>("button[data-heading-id]");
  if (buttons.length === 0) return;
  const clamped = Math.max(0, Math.min(buttons.length - 1, index));
  buttons[clamped].focus();
}

function handleOutlineButtonKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
  const target = event.currentTarget;
  const list = target.closest("ol");
  if (!(list instanceof HTMLOListElement)) return;
  const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>("button[data-heading-id]"));
  const currentIndex = buttons.indexOf(target);
  if (currentIndex === -1) return;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    focusHeadingButton(list, currentIndex + 1);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    focusHeadingButton(list, currentIndex - 1);
  } else if (event.key === "Home") {
    event.preventDefault();
    focusHeadingButton(list, 0);
  } else if (event.key === "End") {
    event.preventDefault();
    focusHeadingButton(list, buttons.length - 1);
  }
}

function useFloatingOutlineDismiss({
  floating,
  panelRef,
  triggerRef,
  onClose,
}: {
  floating: boolean;
  panelRef: RefObject<HTMLElement | null>;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!floating) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target)) return;
      if (triggerRef?.current?.contains(target)) return;
      onCloseRef.current(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [floating, panelRef, triggerRef]);
}

function useOutlinePanelModel({
  floating,
  activeId,
  triggerRef,
  onSelect,
  onClose,
}: {
  floating: boolean;
  activeId: string | null;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onSelect: (headingId: string) => void;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.key === "Process") return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current(true);
    };
    panel.addEventListener("keydown", handleKeyDown);
    return () => panel.removeEventListener("keydown", handleKeyDown);
  }, []);

  useFloatingOutlineDismiss({ floating, panelRef, triggerRef, onClose });

  useEffect(() => {
    if (!floating) return;
    const nav = navRef.current;
    const activeButton = nav?.querySelector<HTMLButtonElement>('button[data-active="true"]');
    const firstButton = nav?.querySelector<HTMLButtonElement>("button[data-heading-id]");
    (activeButton ?? firstButton ?? closeButtonRef.current)?.focus({ preventScroll: true });
  }, [floating]);

  useEffect(() => {
    if (!activeId) return;
    const nav = navRef.current;
    if (!nav) return;
    const activeButton = Array.from(
      nav.querySelectorAll<HTMLButtonElement>("button[data-heading-id]"),
    ).find((button) => button.dataset.headingId === activeId);
    if (activeButton) keepOutlineItemVisible(nav, activeButton);
  }, [activeId]);

  const handleCloseClick = () => onClose(true);
  const handleItemClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const headingId = event.currentTarget.dataset.headingId;
    if (headingId) onSelect(headingId);
  };

  return { panelRef, navRef, closeButtonRef, handleCloseClick, handleItemClick };
}

function OutlineItem({
  entry,
  active,
  onClick,
}: {
  entry: OutlineHeadingEntry;
  active: boolean;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <li
      className={styles.item}
      data-outline-depth={Math.min(entry.depth, 2)}
      data-outline-level={entry.level}
    >
      <button
        type="button"
        className={styles.link}
        data-heading-id={entry.id}
        data-active={active ? "true" : undefined}
        aria-current={active ? "location" : undefined}
        aria-label={formatOutlineHeadingLabel(entry)}
        title={entry.text}
        onClick={onClick}
        onKeyDown={handleOutlineButtonKeyDown}
      >
        <span className={styles.label}>{entry.text}</span>
      </button>
    </li>
  );
}

export function DocumentOutlinePanel({
  headings,
  activeId,
  onSelect,
  onClose,
  floating = false,
  triggerRef,
}: DocumentOutlinePanelProps) {
  const { panelRef, navRef, closeButtonRef, handleCloseClick, handleItemClick } =
    useOutlinePanelModel({
      floating,
      activeId,
      triggerRef,
      onSelect,
      onClose,
    });

  return (
    <aside
      ref={panelRef}
      id="document-outline-panel"
      aria-label="ページアウトライン"
      data-testid="document-outline"
      data-mode={floating ? "floating" : "docked"}
      className={`${styles.panel} ${floating ? styles.floating : styles.docked}`}
    >
      <div className={styles.header}>
        <span className={styles.title}>
          <Icon name="toc" size={14} />
          <span>アウトライン</span>
        </span>
        <IconButton
          ref={closeButtonRef}
          name="close"
          size="sm"
          label="アウトラインを閉じる"
          onClick={handleCloseClick}
        />
      </div>
      <nav ref={navRef} aria-label="見出し一覧" className={styles.nav}>
        {headings.length === 0 ? (
          <p className={styles.empty}>見出し（H1〜H3）がありません</p>
        ) : (
          <ol className={styles.list}>
            {headings.map((entry) => (
              <OutlineItem
                key={entry.id}
                entry={entry}
                active={entry.id === activeId}
                onClick={handleItemClick}
              />
            ))}
          </ol>
        )}
      </nav>
    </aside>
  );
}
