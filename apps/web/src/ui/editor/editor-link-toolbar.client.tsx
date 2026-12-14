import { ToolbarItem, Tooltip, TooltipAnchor, TooltipProvider } from "@ariakit/react";
import { ja } from "@blocknote/core/locales";
import {
  DeleteLinkButton,
  EditLinkButton,
  type LinkToolbarProps,
  preventFocusOnTap,
  useComponentsContext,
  usePortalElement,
} from "@blocknote/react";
import { useEffect, useRef, useState } from "react";
import { report } from "@/application/vault.client";
import { classifyLinkUrl } from "@/ui/editor/external-link";
import { run } from "@/ui/hooks/use-async-action";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor.module.css";

const COPY_FEEDBACK_MS = 1500;
const LINK_SELECTOR = 'a[data-inline-content-type="link"]';

function flushEditorChanges() {
  window.dispatchEvent(new Event("veylo:flush"));
}

function findEditorLinkAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLAnchorElement>(LINK_SELECTOR);
}

/**
 * Handles left-clicks on links while the editor is editable.
 * Flushes pending edits and opens links synchronously with noopener,noreferrer
 * without expanding BlockNote's allowed URI schemes.
 */
export function handleEditorLinkClick(event: MouseEvent): boolean {
  const anchor = findEditorLinkAnchor(event.target);
  if (!anchor || anchor.hasAttribute("download")) return false;
  const rawHref = anchor.getAttribute("href");
  if (!rawHref) return false;

  const classified = classifyLinkUrl(rawHref, window.location.href);
  if (classified.kind === "unsafe") return true;

  if (classified.kind === "external") {
    flushEditorChanges();
    window.open(classified.href, "_blank", "noopener,noreferrer");
    return true;
  }

  if (classified.kind === "internal") {
    flushEditorChanges();
    window.open(classified.href, anchor.target || "_blank", "noopener,noreferrer");
    return true;
  }

  window.open(classified.href, "_blank", "noopener,noreferrer");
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
