import { parseDefaultProps } from "@blocknote/core";
import {
  inferCalloutVariantFromText,
  normalizeCalloutVariant,
} from "@/application/pages/editor-block-models";

function stripLeadingTextLength(root: HTMLElement, length: number): void {
  if (length <= 0) return;
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let remaining = length;
  let current = walker.nextNode();
  while (current && remaining > 0) {
    if (current instanceof Text) {
      const len = current.data.length;
      if (len <= remaining) {
        current.data = "";
        remaining -= len;
      } else {
        current.data = current.data.slice(remaining);
        remaining = 0;
      }
    }
    current = walker.nextNode();
  }
}

/** Parse HTML elements into callout props, stripping label or alert prefixes when matched. */
export function parseCalloutElement(el: HTMLElement) {
  const hasAttr = el.hasAttribute("data-callout-variant");
  if (el.tagName !== "ASIDE" && !hasAttr) return;
  const attr = el.getAttribute("data-callout-variant");
  if (hasAttr) {
    for (const node of el.querySelectorAll(
      ":scope > [data-callout-label], :scope > p > [data-callout-label]",
    )) {
      node.remove();
    }
    const rawText = el.textContent;
    const inferred = attr ? null : inferCalloutVariantFromText(rawText);
    if (inferred) {
      stripLeadingTextLength(el, rawText.length - inferred.stripped.length);
    }
    return {
      ...parseDefaultProps(el),
      variant: normalizeCalloutVariant(attr && attr.length > 0 ? attr : inferred?.variant),
    };
  }
  const rawText = el.textContent;
  const inferred = inferCalloutVariantFromText(rawText);
  if (!inferred) return;
  stripLeadingTextLength(el, rawText.length - inferred.stripped.length);
  return {
    ...parseDefaultProps(el),
    variant: normalizeCalloutVariant(inferred.variant),
  };
}
