import {
  Popover,
  ToolbarItem,
  Tooltip,
  TooltipAnchor,
  TooltipProvider,
  usePopoverStore,
} from "@ariakit/react";
import { ja } from "@blocknote/core/locales";
import {
  DeleteLinkButton,
  EditLinkButton,
  type LinkToolbarProps,
  preventFocusOnTap,
  useComponentsContext,
  useEditorDOMElement,
  usePortalElement,
} from "@blocknote/react";
import { type FocusEvent, useEffect, useRef, useState } from "react";
import { report } from "@/application/vault.client";
import {
  type ClassifiedLink,
  classifyLinkUrl,
  isHandledByInAppPageLinks,
} from "@/ui/editor/external-link";
import { run } from "@/ui/hooks/use-async-action";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor-floating-ui.module.css";

const COPY_FEEDBACK_MS = 1500;
const READ_ONLY_HIDE_DELAY_MS = 180;
const LINK_SELECTOR = 'a[data-inline-content-type="link"]';
const PAGE_MENTION_SELECTOR = 'a[data-page-mention="true"]';

function flushEditorChanges() {
  window.dispatchEvent(new Event("veylo:flush"));
}

function findEditorLinkAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLAnchorElement>(LINK_SELECTOR);
}

function findEditorPageMentionAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLAnchorElement>(PAGE_MENTION_SELECTOR);
}

function openClassifiedLink(
  classified: ClassifiedLink,
  anchor: HTMLAnchorElement,
  event: MouseEvent,
) {
  if (classified.kind === "unsafe") return;
  if (isHandledByInAppPageLinks(classified, event, anchor, window.location.href)) return;
  if (classified.kind === "internal") {
    flushEditorChanges();
    window.open(classified.href, anchor.target || "_blank", "noopener,noreferrer");
    return;
  }
  if (classified.kind === "external") flushEditorChanges();
  window.open(classified.href, "_blank", "noopener,noreferrer");
}

/**
 * Handles left-clicks on links while the editor is editable.
 * ProseMirror invokes `handleClick` on `mousedown` before React's `onClickCapture`
 * (`usePageLinks`) runs, so this defers links owned by `usePageLinks` via the shared
 * `isHandledByInAppPageLinks` contract and opens all other valid links synchronously
 * with `noopener,noreferrer` without expanding BlockNote's allowed URI schemes.
 */
export function handleEditorLinkClick(event: MouseEvent): boolean {
  if (event.defaultPrevented) return true;
  const anchor = findEditorLinkAnchor(event.target);
  if (!anchor || anchor.hasAttribute("download")) return false;
  const rawHref = anchor.getAttribute("href");
  if (!rawHref) {
    event.preventDefault();
    return true;
  }

  const classified = classifyLinkUrl(rawHref, window.location.href);
  if (classified.kind === "unsafe") {
    event.preventDefault();
    return true;
  }
  openClassifiedLink(classified, anchor, event);
  return true;
}

function EditorOpenLinkButton({ url }: Pick<LinkToolbarProps, "url">) {
  const ui = useComponentsContext();
  const portalElement = usePortalElement();
  const classified = classifyLinkUrl(url, window.location.href);
  if (!ui) return null;

  if (classified.kind === "unsafe") {
    return (
      <ui.LinkToolbar.Button
        className="bn-button"
        mainTooltip={ja.link_toolbar.open.tooltip}
        label={ja.link_toolbar.open.tooltip}
        isSelected={false}
        isDisabled
        icon={<Icon name="externalLink" size={16} />}
      />
    );
  }

  const openInNewContext =
    classified.kind === "external" || (classified.kind === "internal" && !classified.inApp);
  const label = openInNewContext ? ja.link_toolbar.open.tooltip : "リンクを開く";
  const anchorElement = (
    <a
      href={classified.href}
      target={openInNewContext ? "_blank" : undefined}
      rel={openInNewContext || classified.kind === "other-safe" ? "noopener noreferrer" : undefined}
    >
      <Icon name="externalLink" size={16} />
    </a>
  );
  const item = (
    <ToolbarItem
      aria-label={label}
      className={styles.linkToolbarAnchor}
      onMouseDown={preventFocusOnTap}
      onClick={flushEditorChanges}
      render={anchorElement}
    />
  );

  return (
    <TooltipProvider>
      <TooltipAnchor render={item} />
      <Tooltip
        className={styles.linkToolbarTooltip}
        gutter={6}
        portal={portalElement !== null}
        portalElement={portalElement}
      >
        <span>{label}</span>
      </Tooltip>
    </TooltipProvider>
  );
}

function useCopyLinkUrl(href: string | null) {
  const [copiedHref, setCopiedHref] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(
    () => () => {
      clearTimeout(timer.current);
    },
    [],
  );

  const copy = () => {
    if (!href) return;
    run(async () => {
      try {
        await navigator.clipboard.writeText(href);
        setCopiedHref(href);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopiedHref(null), COPY_FEEDBACK_MS);
      } catch (error) {
        report(error);
      }
    });
  };

  return { copied: href !== null && copiedHref === href, copy };
}

function CopyLinkButton({ url }: Pick<LinkToolbarProps, "url">) {
  const ui = useComponentsContext();
  const classified = classifyLinkUrl(url, window.location.href);
  const copyHref = classified.kind === "unsafe" ? null : classified.href;
  const { copied, copy } = useCopyLinkUrl(copyHref);
  if (!ui) return null;

  const label = copied ? "URLをコピーしました" : "URLをコピー";
  return (
    <ui.LinkToolbar.Button
      className="bn-button"
      mainTooltip={label}
      label={label}
      isSelected={copied}
      isDisabled={copyHref === null}
      onClick={copy}
      icon={<Icon name={copied ? "check" : "copy"} size={16} />}
    />
  );
}

/** Link toolbar with standard anchor navigation (noopener noreferrer) and explicit URL copy fallback. */
export function EditorLinkToolbar(props: LinkToolbarProps) {
  const ui = useComponentsContext();
  if (!ui) return null;

  return (
    <ui.LinkToolbar.Root className="bn-toolbar bn-link-toolbar">
      <EditLinkButton
        url={props.url}
        text={props.text}
        range={props.range}
        setToolbarOpen={props.setToolbarOpen}
        setToolbarPositionFrozen={props.setToolbarPositionFrozen}
      />
      <EditorOpenLinkButton url={props.url} />
      <CopyLinkButton url={props.url} />
      <DeleteLinkButton range={props.range} setToolbarOpen={props.setToolbarOpen} />
    </ui.LinkToolbar.Root>
  );
}

type ActiveReadOnlyLink = {
  anchor: HTMLAnchorElement;
  url: string;
};

function findToolbarTargetAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  return findEditorLinkAnchor(target) ?? findEditorPageMentionAnchor(target);
}

function resolveSafeLinkAnchor(
  target: EventTarget | null,
  editorDOMElement: HTMLElement | null | undefined,
): ActiveReadOnlyLink | null {
  if (!editorDOMElement) return null;
  const anchor = findToolbarTargetAnchor(target);
  if (!anchor || !anchor.isConnected || !editorDOMElement.contains(anchor)) return null;
  const rawHref = anchor.getAttribute("href");
  if (!rawHref) return null;
  if (classifyLinkUrl(rawHref, window.location.href).kind === "unsafe") return null;
  return { anchor, url: rawHref };
}

function reconcileActiveLink(
  current: ActiveReadOnlyLink | null,
  editorDOMElement: HTMLElement,
): ActiveReadOnlyLink | null {
  if (!current) return null;
  const next = resolveSafeLinkAnchor(current.anchor, editorDOMElement);
  if (!next) return null;
  if (next.anchor === current.anchor && next.url === current.url) return current;
  return next;
}

function classifyReadOnlyLeave(
  related: EventTarget | null,
  editorDOMElement: HTMLElement | null | undefined,
  popoverEl: HTMLDivElement | null,
): "keep" | "dismiss" | "schedule" {
  if (related instanceof Node && popoverEl?.contains(related)) return "keep";
  if (resolveSafeLinkAnchor(related, editorDOMElement)) return "keep";
  return findToolbarTargetAnchor(related) ? "dismiss" : "schedule";
}

function attachReadOnlyLinkListeners(
  editorDOMElement: HTMLElement,
  popoverRef: { current: HTMLDivElement | null },
  hideTimer: { current: ReturnType<typeof setTimeout> | undefined },
  setActiveLink: (
    next:
      | ActiveReadOnlyLink
      | null
      | ((current: ActiveReadOnlyLink | null) => ActiveReadOnlyLink | null),
  ) => void,
) {
  const clear = () => {
    clearTimeout(hideTimer.current);
    hideTimer.current = undefined;
  };
  const dismissNow = () => {
    clear();
    setActiveLink(null);
  };
  const schedule = () => {
    clear();
    hideTimer.current = setTimeout(() => setActiveLink(null), READ_ONLY_HIDE_DELAY_MS);
  };
  const activate = (target: EventTarget | null) => {
    const anchor = findToolbarTargetAnchor(target);
    if (!anchor) return;
    clear();
    setActiveLink(resolveSafeLinkAnchor(anchor, editorDOMElement));
  };
  const onMouseOver = (event: MouseEvent) => activate(event.target);
  const onFocusIn = (event: globalThis.FocusEvent) => activate(event.target);
  const onLeave = (related: EventTarget | null) => {
    const action = classifyReadOnlyLeave(related, editorDOMElement, popoverRef.current);
    if (action === "dismiss") dismissNow();
    else if (action === "schedule") schedule();
  };
  const onMouseOut = (event: MouseEvent) => {
    if (findToolbarTargetAnchor(event.target)) onLeave(event.relatedTarget);
  };
  const onFocusOut = (event: globalThis.FocusEvent) => {
    if (findToolbarTargetAnchor(event.target)) onLeave(event.relatedTarget);
  };
  const observer = new MutationObserver(() => {
    setActiveLink((current) => reconcileActiveLink(current, editorDOMElement));
  });
  observer.observe(editorDOMElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["href", "data-inline-content-type", "data-page-mention"],
  });
  editorDOMElement.addEventListener("mouseover", onMouseOver);
  editorDOMElement.addEventListener("focusin", onFocusIn);
  editorDOMElement.addEventListener("mouseout", onMouseOut);
  editorDOMElement.addEventListener("focusout", onFocusOut);
  return () => {
    clear();
    observer.disconnect();
    editorDOMElement.removeEventListener("mouseover", onMouseOver);
    editorDOMElement.removeEventListener("focusin", onFocusIn);
    editorDOMElement.removeEventListener("mouseout", onMouseOut);
    editorDOMElement.removeEventListener("focusout", onFocusOut);
  };
}

function useReadOnlyLinkTarget(editorDOMElement: HTMLElement | null | undefined) {
  const [activeLink, setActiveLink] = useState<ActiveReadOnlyLink | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancelHide = () => {
    clearTimeout(hideTimer.current);
    hideTimer.current = undefined;
  };
  const dismissNow = () => {
    cancelHide();
    setActiveLink(null);
  };
  const scheduleHide = () => {
    cancelHide();
    hideTimer.current = setTimeout(() => setActiveLink(null), READ_ONLY_HIDE_DELAY_MS);
  };

  useEffect(() => {
    if (!editorDOMElement) return;
    return attachReadOnlyLinkListeners(editorDOMElement, popoverRef, hideTimer, setActiveLink);
  }, [editorDOMElement]);

  const onPopoverBlur = (event: FocusEvent<HTMLDivElement>) => {
    const action = classifyReadOnlyLeave(event.relatedTarget, editorDOMElement, popoverRef.current);
    if (action === "dismiss") dismissNow();
    else if (action === "schedule") scheduleHide();
  };

  const liveLink = activeLink ? resolveSafeLinkAnchor(activeLink.anchor, editorDOMElement) : null;
  const getAnchorRect = () => liveLink?.anchor.getBoundingClientRect() ?? null;

  return {
    activeLink: liveLink,
    setActiveLink,
    popoverRef,
    cancelHide,
    scheduleHide,
    onPopoverBlur,
    getAnchorRect,
  };
}

/**
 * Minimal read-only link toolbar exposing open-anchor and URL copy actions
 * without requiring edit permission or intercepting native link clicks.
 */
export function ReadOnlyLinkToolbarController() {
  const ui = useComponentsContext();
  const editorDOMElement = useEditorDOMElement();
  const portalElement = usePortalElement();
  const {
    activeLink,
    setActiveLink,
    popoverRef,
    cancelHide,
    scheduleHide,
    onPopoverBlur,
    getAnchorRect,
  } = useReadOnlyLinkTarget(editorDOMElement);

  const handleOpenChange = (open: boolean) => {
    if (!open) setActiveLink(null);
  };
  const popover = usePopoverStore({
    open: activeLink !== null,
    setOpen: handleOpenChange,
    placement: "top-start",
  });

  if (!ui || !activeLink) return null;

  return (
    <Popover
      ref={popoverRef}
      store={popover}
      gutter={8}
      getAnchorRect={getAnchorRect}
      modal={false}
      autoFocusOnShow={false}
      portal={portalElement !== null}
      portalElement={portalElement}
      unmountOnHide
      className={styles.readOnlyLinkPopover}
      onMouseEnter={cancelHide}
      onMouseLeave={scheduleHide}
      onFocus={cancelHide}
      onBlur={onPopoverBlur}
    >
      <ui.LinkToolbar.Root className="bn-toolbar bn-link-toolbar">
        <EditorOpenLinkButton url={activeLink.url} />
        <CopyLinkButton url={activeLink.url} />
      </ui.LinkToolbar.Root>
    </Popover>
  );
}
