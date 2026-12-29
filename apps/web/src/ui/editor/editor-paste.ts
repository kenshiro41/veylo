import { classifyLinkUrl } from "@/ui/editor/external-link";

const WORD_HTML_PATTERN =
  /urn:schemas-microsoft-com:office:word|<meta\b[^>]*Word\.Document|mso-list\s*:\s*l\d+\s+level\d+|class=["']?Mso/i;
const GOOGLE_DOCS_HTML_PATTERN = /docs-internal-guid-/i;

const DANGEROUS_ELEMENTS = new Set([
  "SCRIPT",
  "STYLE",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "APPLET",
  "FORM",
  "INPUT",
  "BUTTON",
  "TEXTAREA",
  "SELECT",
  "OPTION",
  "META",
  "LINK",
  "BASE",
  "SVG",
  "MATH",
  "NOSCRIPT",
  "TEMPLATE",
  "HEAD",
  "TITLE",
]);

const MEDIA_ELEMENTS = new Set(["IMG", "VIDEO", "AUDIO", "SOURCE", "PICTURE"]);

const SAFE_INLINE_STYLE_PROPS = new Set([
  "text-align",
  "font-weight",
  "font-style",
  "text-decoration",
  "text-decoration-line",
]);

export type PasteSourceKind = "word" | "google-docs" | "html";

/** Classify pasted HTML source so Word/Google Docs rich HTML is not overridden by Markdown heuristics. */
export function classifyHtmlPasteSource(html: string): PasteSourceKind {
  if (WORD_HTML_PATTERN.test(html)) return "word";
  if (GOOGLE_DOCS_HTML_PATTERN.test(html)) return "google-docs";
  return "html";
}

function isSafeLinkHref(rawHref: string, baseUrl: string): string | null {
  const classified = classifyLinkUrl(rawHref, baseUrl);
  if (classified.kind === "unsafe") return null;
  return classified.href;
}

function isSafeExternalOrInternalHttpUrl(rawUrl: string, baseUrl: string): string | null {
  const classified = classifyLinkUrl(rawUrl, baseUrl);
  if (classified.kind === "external" || classified.kind === "internal") {
    return classified.href;
  }
  return null;
}

function stripOfficeAndDangerousMarkup(doc: Document): void {
  const toRemove: Element[] = [];
  for (const el of doc.body.querySelectorAll("*")) {
    const tag = el.tagName.toUpperCase();
    if (DANGEROUS_ELEMENTS.has(tag) || tag.includes(":")) {
      toRemove.push(el);
    }
  }
  for (const el of toRemove) el.remove();
}

function unwrapElement(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  el.remove();
}

function isGoogleDocsNormalBoldWrapper(el: Element): boolean {
  if (el.tagName !== "B") return false;
  const id = el.getAttribute("id") ?? "";
  const style = el.getAttribute("style") ?? "";
  return GOOGLE_DOCS_HTML_PATTERN.test(id) || /font-weight\s*:\s*(?:normal|400)\b/i.test(style);
}

function parseStyleDeclarations(styleAttr: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of styleAttr.split(";")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const value = part
      .slice(colon + 1)
      .trim()
      .toLowerCase();
    if (prop && value) map.set(prop, value);
  }
  return map;
}

function wrapChildrenWithTag(doc: Document, el: Element, tagName: string): void {
  const wrapper = doc.createElement(tagName);
  while (el.firstChild) wrapper.appendChild(el.firstChild);
  el.appendChild(wrapper);
}

function promoteSemanticInlineStyles(doc: Document, el: Element): void {
  if (el.tagName !== "SPAN") return;
  const styleAttr = el.getAttribute("style");
  if (!styleAttr) return;
  const styles = parseStyleDeclarations(styleAttr);
  const fontWeight = styles.get("font-weight") ?? "";
  const fontStyle = styles.get("font-style") ?? "";
  const decoration = styles.get("text-decoration-line") ?? styles.get("text-decoration") ?? "";
  if (fontWeight === "bold" || Number.parseInt(fontWeight, 10) >= 600) {
    wrapChildrenWithTag(doc, el, "strong");
  }
  if (fontStyle === "italic" || fontStyle === "oblique") {
    wrapChildrenWithTag(doc, el, "em");
  }
  if (decoration.includes("underline")) {
    wrapChildrenWithTag(doc, el, "u");
  }
  if (decoration.includes("line-through")) {
    wrapChildrenWithTag(doc, el, "s");
  }
}

const STYLE_ALLOWED_TAGS = new Set(["TD", "TH", "P", "H1", "H2", "H3", "H4", "H5", "H6"]);

function sanitizeStyleAttribute(el: Element, rawStyle: string, tag: string): void {
  if (!STYLE_ALLOWED_TAGS.has(tag)) {
    el.removeAttribute("style");
    return;
  }
  const styles = parseStyleDeclarations(rawStyle);
  const kept: string[] = [];
  for (const [prop, value] of styles) {
    if (SAFE_INLINE_STYLE_PROPS.has(prop) && !/url\s*\(|expression\s*\(|javascript:/i.test(value)) {
      kept.push(`${prop}:${value}`);
    }
  }
  if (kept.length > 0) {
    el.setAttribute("style", kept.join(";"));
  } else {
    el.removeAttribute("style");
  }
}

function sanitizeAttributes(el: Element): void {
  const tag = el.tagName.toUpperCase();
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    if (name.startsWith("on") || name === "srcdoc" || name === "formaction") {
      el.removeAttribute(attr.name);
    } else if (name === "style") {
      sanitizeStyleAttribute(el, attr.value, tag);
    } else if (name === "class" || name === "id" || name.startsWith("data-mso")) {
      el.removeAttribute(attr.name);
    }
  }
}

function sanitizeMediaElement(doc: Document, el: Element, baseUrl: string): void {
  if (el.tagName === "SOURCE") {
    el.remove();
    return;
  }
  if (el.tagName === "PICTURE") {
    const img = el.querySelector("img");
    if (img) {
      el.replaceWith(img);
      sanitizeMediaElement(doc, img, baseUrl);
    } else {
      el.remove();
    }
    return;
  }
  const rawSrc = el.getAttribute("src") ?? "";
  const alt = (el.getAttribute("alt") ?? "").trim();
  const safeUrl = isSafeExternalOrInternalHttpUrl(rawSrc, baseUrl);
  if (safeUrl) {
    // Convert external media to an inert link so pasting never triggers unsolicited network fetches.
    const anchor = doc.createElement("a");
    anchor.setAttribute("href", safeUrl);
    anchor.textContent = alt || safeUrl;
    el.replaceWith(anchor);
    return;
  }
  if (alt) {
    el.replaceWith(doc.createTextNode(alt));
  } else {
    el.remove();
  }
}

function sanitizeAnchorElement(el: Element, baseUrl: string): boolean {
  const rawHref = el.getAttribute("href");
  if (!rawHref) {
    unwrapElement(el);
    return true;
  }
  const safeHref = isSafeLinkHref(rawHref, baseUrl);
  if (!safeHref) {
    unwrapElement(el);
    return true;
  }
  el.setAttribute("href", safeHref);
  return false;
}

/**
 * Sanitize untrusted clipboard HTML (Word, Google Docs, web pages) before BlockNote parses it.
 * Removes scripts/styles/event handlers, strips unsafe link schemes, and converts external
 * media elements into safe links to prevent unsolicited external media fetches.
 */
export function sanitizePastedHtml(rawHtml: string, baseUrl: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, "text/html");
  stripOfficeAndDangerousMarkup(doc);

  const elements = Array.from(doc.body.querySelectorAll("*"));
  for (const el of elements) {
    if (!el.isConnected) continue;
    if (isGoogleDocsNormalBoldWrapper(el)) {
      unwrapElement(el);
      continue;
    }
    if (MEDIA_ELEMENTS.has(el.tagName)) {
      sanitizeMediaElement(doc, el, baseUrl);
      continue;
    }
    if (el.tagName === "A" && sanitizeAnchorElement(el, baseUrl)) {
      continue;
    }
    promoteSemanticInlineStyles(doc, el);
    sanitizeAttributes(el);
  }

  return doc.body.innerHTML;
}

const MARKDOWN_IMAGE_PATTERN = /!\[([^\]]*)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g;
const MARKDOWN_LINK_PATTERN = /(?<!!)\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g;

const MARKDOWN_BLOCK_OR_INLINE_PATTERNS = [
  /(?:^|\n) {0,3}#{1,6} +\S/,
  /(?:^|\n) {0,3}(?:```|~~~)/,
  /(?:^|\n) {0,3}[-*+] +\S/,
  /(?:^|\n) {0,3}\d+\. +\S/,
  /(?:^|\n) {0,3}> +\S/,
  /(?:^|\n) {0,3}- \[[ xX]\] +\S/,
  /\*\*[^\s*](?:[^*\n]*[^\s*])?\*\*/,
  /~~[^\s~](?:[^~\n]*[^\s~])?~~/,
  /`[^`\n]+`/,
  /!?\[[^\]]+\]\([^)\s]+\)/,
  /^\s*\|.+\|\s*\n\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/m,
];

const RICH_HTML_TAG_PATTERN =
  /<(?:h[1-6]|ul|ol|li|table|thead|tbody|tr|td|th|blockquote|strong|em|b|i|u|s|del|a|code|pre)\b/i;

/** Return true when plain text contains recognizable Markdown syntax (avoiding false positives on snake_case identifiers). */
export function hasMarkdownSyntax(text: string): boolean {
  if (!text.trim()) return false;
  return MARKDOWN_BLOCK_OR_INLINE_PATTERNS.some((pattern) => pattern.test(text));
}

/** Return true when HTML already contains semantic rich-text tags rather than a bare wrapper. */
export function hasRichHtmlStructure(html: string): boolean {
  return RICH_HTML_TAG_PATTERN.test(html);
}

/**
 * Sanitize pasted Markdown text so external images become safe links (no unsolicited fetches)
 * and unsafe link schemes (`javascript:`, `data:`, `file:`, etc.) are downgraded to plain text.
 */
export function sanitizePastedMarkdown(markdown: string, baseUrl: string): string {
  const withoutExternalImages = markdown.replace(
    MARKDOWN_IMAGE_PATTERN,
    (_full, alt: string, rawUrl: string) => {
      const safeUrl = isSafeExternalOrInternalHttpUrl(rawUrl, baseUrl);
      const label = alt.trim();
      if (safeUrl) return `[${label || safeUrl}](${safeUrl})`;
      return label;
    },
  );
  return withoutExternalImages.replace(
    MARKDOWN_LINK_PATTERN,
    (_full, label: string, rawUrl: string) => {
      const safeHref = isSafeLinkHref(rawUrl, baseUrl);
      if (!safeHref) return label;
      return `[${label}](${safeHref})`;
    },
  );
}
