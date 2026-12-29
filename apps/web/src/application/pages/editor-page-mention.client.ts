import { createInlineContentSpec } from "@blocknote/core";
import {
  isValidPageId,
  MISSING_PAGE_MENTION_LABEL,
  normalizePageMentionTitle,
  PAGE_MENTION_TYPE,
  resolvePageMentionDisplay,
} from "@/application/pages/page-links-model";
import { useVault } from "@/application/vault-state.client";
import { isMemberTarget, memberLabel, MEMBER_FALLBACK } from "./member-mention.client";

function readOpenWorkspaceItems() {
  const state = useVault.getState();
  return state.phase === "open" ? state.items : [];
}

function applyMentionDom(
  anchor: HTMLAnchorElement,
  iconEl: HTMLSpanElement,
  titleEl: HTMLSpanElement,
  props: { pageId: string; fallbackTitle: string },
): void {
  const resolved = resolvePageMentionDisplay(props, readOpenWorkspaceItems());
  iconEl.textContent = resolved.icon;
  titleEl.textContent = resolved.title;
  anchor.setAttribute("data-page-id", resolved.pageId);
  anchor.setAttribute("data-mention-missing", resolved.found ? "false" : "true");
  if (resolved.href) {
    anchor.setAttribute("href", resolved.href);
  } else {
    anchor.removeAttribute("href");
  }
  anchor.title = resolved.found
    ? resolved.title
    : `${resolved.title}（${MISSING_PAGE_MENTION_LABEL}）`;
}

function parsePageMentionElement(
  el: HTMLElement,
): { pageId: string; fallbackTitle: string } | undefined {
  if (!el.matches('a[data-page-mention], [data-inline-content-type="pageMention"]')) {
    return;
  }
  const attrId = el.getAttribute("data-page-id") ?? el.getAttribute("data-page-mention") ?? "";
  const href = el.getAttribute("href") ?? "";
  const hashMatch = /^#page=([0-9a-f-]{36})$/i.exec(href.trim());
  const candidateId = isValidPageId(attrId)
    ? attrId.toLowerCase()
    : hashMatch && isValidPageId(hashMatch[1])
      ? hashMatch[1].toLowerCase()
      : "";
  if (!candidateId) return;
  const rawFallback =
    el.getAttribute("data-fallback-title") ??
    el.querySelector(".bn-page-mention-title")?.textContent ??
    el.textContent;
  return {
    pageId: candidateId,
    fallbackTitle: normalizePageMentionTitle(rawFallback, ""),
  };
}

const basePageMentionSpec = createInlineContentSpec(
  {
    type: PAGE_MENTION_TYPE,
    propSchema: {
      pageId: { default: "" },
      fallbackTitle: { default: "" },
    },
    content: "none" as const,
  },
  {
    render(inlineContent) {
      const target = inlineContent.props.pageId;
      if (isMemberTarget(target)) {
        const dom = document.createElement("span");
        dom.className = "bn-page-mention";
        dom.contentEditable = "false";
        const sync = () => {
          const label = memberLabel(useVault.getState(), target);
          if (dom.textContent !== label) dom.textContent = label;
        };
        sync();
        return { dom, destroy: useVault.subscribe(sync) };
      }
      const anchor = document.createElement("a");
      anchor.className = "bn-page-mention";
      anchor.setAttribute("data-page-mention", "true");
      anchor.setAttribute("contenteditable", "false");

      const iconEl = document.createElement("span");
      iconEl.className = "bn-page-mention-icon";
      iconEl.setAttribute("aria-hidden", "true");

      const titleEl = document.createElement("span");
      titleEl.className = "bn-page-mention-title";

      anchor.append(iconEl, titleEl);

      const sync = () => {
        applyMentionDom(anchor, iconEl, titleEl, inlineContent.props);
      };
      sync();

      let lastSignature = `${iconEl.textContent}\u0000${titleEl.textContent}\u0000${anchor.getAttribute("data-mention-missing")}`;
      const unsubscribe = useVault.subscribe(() => {
        sync();
        const nextSignature = `${iconEl.textContent}\u0000${titleEl.textContent}\u0000${anchor.getAttribute("data-mention-missing")}`;
        if (nextSignature !== lastSignature) {
          lastSignature = nextSignature;
        }
      });

      return {
        dom: anchor,
        destroy() {
          unsubscribe();
        },
      };
    },
    parse(el) {
      return parsePageMentionElement(el);
    },
    toExternalHTML(inlineContent) {
      if (isMemberTarget(inlineContent.props.pageId)) {
        const dom = document.createElement("span");
        dom.textContent = MEMBER_FALLBACK;
        return { dom };
      }
      const resolved = resolvePageMentionDisplay(inlineContent.props, readOpenWorkspaceItems());
      if (!resolved.href) {
        const span = document.createElement("span");
        span.textContent = resolved.title;
        return { dom: span };
      }
      const anchor = document.createElement("a");
      anchor.setAttribute("href", resolved.href);
      anchor.setAttribute("data-page-mention", "true");
      anchor.setAttribute("data-page-id", resolved.pageId);
      anchor.setAttribute(
        "data-fallback-title",
        normalizePageMentionTitle(
          resolved.found ? resolved.title : inlineContent.props.fallbackTitle,
          resolved.title,
        ),
      );
      anchor.textContent = resolved.title;
      return { dom: anchor };
    },
  },
);

export const pageMentionInlineContentSpec: typeof basePageMentionSpec = {
  ...basePageMentionSpec,
  implementation: {
    ...basePageMentionSpec.implementation,
    // Raise parse rule priority above Tiptap's link mark (default 50) so `<a data-page-mention>` round-trips as `pageMention`.
    node: basePageMentionSpec.implementation.node.extend({
      parseHTML() {
        return (this.parent?.() ?? []).map((rule) => ({ ...rule, priority: 100 }));
      },
    }),
  },
};

export function createPageMentionInlineContent(item: {
  id: string;
  title: string;
  icon?: string;
}): {
  type: typeof PAGE_MENTION_TYPE;
  props: { pageId: string; fallbackTitle: string };
} {
  return {
    type: PAGE_MENTION_TYPE,
    props: {
      pageId: item.id,
      fallbackTitle: normalizePageMentionTitle(item.title),
    },
  };
}
