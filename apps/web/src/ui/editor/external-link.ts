import * as v from "valibot";
import { idSchema } from "@veylo/shared";

// Matches BlockNote's default Link mark allowlist without expanding allowed schemes.
const ALLOWED_NON_HTTP_PROTOCOLS = new Set([
  "ftp:",
  "ftps:",
  "mailto:",
  "tel:",
  "callto:",
  "sms:",
  "cid:",
  "xmpp:",
]);

const UNICODE_WHITESPACE = /\s/u;
const EXPLICIT_SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const WORKSPACE_PAGE_ROUTE = /^\/([^/]+)\/pages\/([^/]+)\/?$/;
const INTERNAL_HASH_LINK = /^#(page|file)=([0-9a-f-]{36})$/;

export type ClassifiedLink =
  | { kind: "external"; href: string }
  | { kind: "internal"; href: string; target: URL; inApp: boolean }
  | { kind: "other-safe"; href: string }
  | { kind: "unsafe" };

export type LinkClickEvent = Pick<
  MouseEvent,
  "button" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey"
>;

export type LinkAnchorLike = Pick<HTMLAnchorElement, "target" | "hasAttribute">;

function stripControlAndWhitespace(value: string): string {
  let cleaned = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || UNICODE_WHITESPACE.test(ch)) continue;
    cleaned += ch;
  }
  return cleaned;
}

function parseSafeUrl(rawHref: string, baseUrl: string): { target: URL; base: URL } | null {
  const cleaned = stripControlAndWhitespace(rawHref);
  if (!cleaned) return null;
  const schemeMatch = EXPLICIT_SCHEME.exec(cleaned);
  if (schemeMatch) {
    const protocol = `${schemeMatch[1].toLowerCase()}:`;
    if (
      protocol !== "http:" &&
      protocol !== "https:" &&
      !ALLOWED_NON_HTTP_PROTOCOLS.has(protocol)
    ) {
      return null;
    }
  }
  try {
    const base = new URL(baseUrl);
    const target = new URL(rawHref, base);
    return { target, base };
  } catch {
    return null;
  }
}

export function isWorkspacePagePath(pathname: string): RegExpExecArray | null {
  const match = WORKSPACE_PAGE_ROUTE.exec(pathname);
  if (!match) return null;
  if (!v.safeParse(idSchema, match[1]).success || !v.safeParse(idSchema, match[2]).success) {
    return null;
  }
  return match;
}

export function isInternalHashLink(target: URL, base: URL): RegExpExecArray | null {
  if (target.pathname !== base.pathname && target.pathname !== "/") return null;
  return INTERNAL_HASH_LINK.exec(target.hash);
}

/**
 * Returns true for unmodified primary-button clicks on anchors that do not opt
 * into a new browsing context or download. Shared between `usePageLinks` (click
 * capture) and `handleEditorLinkClick` (ProseMirror mousedown click handler).
 */
export function isPlainLinkClick(event: LinkClickEvent, anchor: LinkAnchorLike | null): boolean {
  return (
    event.button === 0 &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.altKey &&
    anchor?.target !== "_blank" &&
    !anchor?.hasAttribute("download")
  );
}

/**
 * Returns true when `usePageLinks` will handle the link in-app on click
 * (`#page=`/`#file=` hash links always, or workspace page routes on plain click
 * without `target="_blank"`).
 */
export function isHandledByInAppPageLinks(
  classified: ClassifiedLink,
  event: LinkClickEvent,
  anchor: LinkAnchorLike | null,
  baseUrl: string,
): boolean {
  if (classified.kind !== "internal") return false;
  if (!classified.target.hash && isWorkspacePagePath(classified.target.pathname)) {
    return isPlainLinkClick(event, anchor);
  }
  return isInternalHashLink(classified.target, new URL(baseUrl)) !== null;
}

/**
 * Classifies a raw link href into external HTTP(S), internal same-origin,
 * other allowed URI schemes (e.g. mailto/tel), or unsafe.
 */
export function classifyLinkUrl(rawHref: string, baseUrl: string): ClassifiedLink {
  const parsed = parseSafeUrl(rawHref, baseUrl);
  if (!parsed) return { kind: "unsafe" };
  const { target, base } = parsed;

  if (target.protocol === "http:" || target.protocol === "https:") {
    if (target.origin !== base.origin) {
      return { kind: "external", href: target.href };
    }
    const inApp =
      (!target.hash && isWorkspacePagePath(target.pathname) !== null) ||
      isInternalHashLink(target, base) !== null;
    return { kind: "internal", href: target.href, target, inApp };
  }

  if (ALLOWED_NON_HTTP_PROTOCOLS.has(target.protocol)) {
    return { kind: "other-safe", href: target.href };
  }

  return { kind: "unsafe" };
}
