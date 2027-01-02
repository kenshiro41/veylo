import {
  BlockNoteSchema,
  createBlockSpec,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
  defaultProps,
  defaultStyleSpecs,
} from "@blocknote/core";
import {
  editorAudioBlockSpec,
  editorFileBlockSpec,
  editorImageBlockSpec,
  editorVideoBlockSpec,
} from "@/application/pages/editor-attachment-blocks.client";
import {
  CALLOUT_VARIANT_META,
  CALLOUT_VARIANTS,
  type CalloutVariant,
  extractDocumentHeadings,
  nextCalloutVariant,
  normalizeCalloutVariant,
  type TocHeadingEntry,
} from "@/application/pages/editor-block-models";
import { parseCalloutElement } from "@/application/pages/editor-callout-parse.client";
import { editorCodeBlockSpec, observeEditable } from "@/application/pages/editor-code-block.client";
import { inlineMathInlineContentSpec } from "@/application/pages/editor-math-inline.client";
import { mathBlockSpec } from "@/application/pages/editor-math.client";
import { pageMentionInlineContentSpec } from "@/application/pages/editor-page-mention.client";
import { suggestionStyleSpec } from "@/application/pages/page-suggestions.client";
import { requireValue } from "@veylo/shared";

const checklist = defaultBlockSpecs.checkListItem;
const renderChecklist = requireValue(checklist.implementation.render);

const renderAccessibleChecklist: typeof renderChecklist = function (block, editor) {
  const view = renderChecklist.call(this, block, editor);
  const checkbox = requireValue(view.dom.querySelector<HTMLInputElement>('input[type="checkbox"]'));
  const content = requireValue(view.contentDOM);
  content.id = `checklist-${crypto.randomUUID()}`;
  checkbox.setAttribute("aria-label", "空のチェック項目");

  const syncEditable = () => {
    checkbox.disabled = !editor.isEditable;
  };
  syncEditable();

  // ProseMirror fills and updates contentDOM after render, including remote edits.
  const updateLabel = () => {
    if (content.textContent.trim()) {
      if (!checkbox.hasAttribute("aria-labelledby")) {
        checkbox.setAttribute("aria-labelledby", content.id);
      }
    } else if (checkbox.hasAttribute("aria-labelledby")) {
      checkbox.removeAttribute("aria-labelledby");
    }
  };
  updateLabel();
  const observer = new MutationObserver(updateLabel);
  observer.observe(content, { childList: true, characterData: true, subtree: true });
  const stopEditable = observeEditable(editor, content, syncEditable);

  return {
    ...view,
    ignoreMutation(mutation) {
      if (
        mutation.type === "attributes" &&
        mutation.target === checkbox &&
        (mutation.attributeName === "aria-labelledby" || mutation.attributeName === "disabled")
      ) {
        return true;
      }
      return view.ignoreMutation?.(mutation) ?? false;
    },
    destroy() {
      stopEditable();
      observer.disconnect();
      view.destroy?.();
    },
  };
};

const SVG_NS = "http://www.w3.org/2000/svg";

const ICON_PATHS: Record<"info" | "tip" | "alert" | "danger" | "toc", string> = {
  info: "M12 16v-4 M12 8h.01 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
  tip: "M9 18h6 M10 22h4 M12 2a7 7 0 0 0-4 12.7c.6.4 1 1.1 1 1.8V17h6v-.5c0-.7.4-1.4 1-1.8A7 7 0 0 0 12 2Z",
  alert: "M12 8v4m0 4h.01 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
  danger: "M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86L7.86 2Z M12 8v4 M12 16h.01",
  toc: "M8 6h13 M11 12h10 M11 18h10 M3.5 6h.01 M6.5 12h.01 M6.5 18h.01",
};

function createSvgIcon(name: keyof typeof ICON_PATHS, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICON_PATHS[name]);
  svg.appendChild(path);
  return svg;
}

function setSvgIconPath(svg: SVGSVGElement, name: keyof typeof ICON_PATHS): void {
  const path = svg.querySelector("path");
  if (path) path.setAttribute("d", ICON_PATHS[name]);
}

function createCalloutDom(initialVariant: CalloutVariant) {
  const root = document.createElement("aside");
  root.className = "bn-callout";
  root.setAttribute("role", "note");

  const meta = document.createElement("div");
  meta.className = "bn-callout-meta";
  meta.setAttribute("contenteditable", "false");

  const button = document.createElement("button");
  button.type = "button";
  button.className = "bn-callout-variant-button";

  const icon = createSvgIcon(CALLOUT_VARIANT_META[initialVariant].iconName, 16);
  const badge = document.createElement("span");
  badge.className = "bn-callout-badge";
  button.append(icon, badge);
  meta.appendChild(button);

  const body = document.createElement("div");
  body.className = "bn-callout-body bn-inline-content";
  root.append(meta, body);

  return { root, meta, button, icon, badge, body };
}

function applyCalloutVariantDom(
  elements: ReturnType<typeof createCalloutDom>,
  variant: CalloutVariant,
  editable: boolean,
): void {
  const info = CALLOUT_VARIANT_META[variant];
  elements.root.setAttribute("data-callout-variant", variant);
  elements.root.setAttribute("aria-label", `${info.label}コールアウト`);
  setSvgIconPath(elements.icon, info.iconName);
  elements.badge.textContent = info.label;
  elements.button.disabled = !editable;
  elements.button.setAttribute(
    "aria-label",
    editable ? `${info.label}コールアウト — 種類を切り替え` : `${info.label}コールアウト`,
  );
  if (editable) {
    elements.button.removeAttribute("tabindex");
  } else {
    elements.button.setAttribute("tabindex", "-1");
  }
}

function preventMouseDown(event: MouseEvent): void {
  event.preventDefault();
}

const calloutBlockSpec = createBlockSpec(
  {
    type: "callout" as const,
    propSchema: {
      variant: {
        default: "info",
        values: CALLOUT_VARIANTS,
      },
      textAlignment: defaultProps.textAlignment,
      textColor: defaultProps.textColor,
      backgroundColor: defaultProps.backgroundColor,
    },
    content: "inline" as const,
  },
  {
    render(block, editor) {
      let currentVariant = normalizeCalloutVariant(block.props.variant);
      const elements = createCalloutDom(currentVariant);
      applyCalloutVariantDom(elements, currentVariant, editor.isEditable);

      const handleClick = (event: MouseEvent) => {
        event.stopPropagation();
        if (!editor.isEditable) return;
        const latest = editor.getBlock(block.id);
        const latestVariant =
          latest?.type === "callout"
            ? normalizeCalloutVariant(latest.props.variant)
            : currentVariant;
        const next = nextCalloutVariant(latestVariant);
        currentVariant = next;
        editor.updateBlock(block.id, { props: { variant: next } });
        applyCalloutVariantDom(elements, next, editor.isEditable);
      };

      elements.button.addEventListener("mousedown", preventMouseDown);
      elements.button.addEventListener("click", handleClick);
      const stopEditable = observeEditable(editor, elements.root, () => {
        applyCalloutVariantDom(elements, currentVariant, editor.isEditable);
      });

      return {
        dom: elements.root,
        contentDOM: elements.body,
        update(node) {
          if (node.type.name !== "callout") return false;
          currentVariant = normalizeCalloutVariant(node.attrs.variant);
          applyCalloutVariantDom(elements, currentVariant, editor.isEditable);
          return true;
        },
        ignoreMutation(mutation) {
          if (elements.meta.contains(mutation.target)) return true;
          return (
            mutation.type === "attributes" &&
            mutation.target === elements.root &&
            (mutation.attributeName === "data-callout-variant" ||
              mutation.attributeName === "aria-label")
          );
        },
        destroy() {
          stopEditable();
          elements.button.removeEventListener("mousedown", preventMouseDown);
          elements.button.removeEventListener("click", handleClick);
        },
      };
    },
    parse(el) {
      return parseCalloutElement(el);
    },
    runsBefore: ["quote"],
    /**
     * Serializes callouts as `<blockquote data-callout-variant="...">` with a labeled prefix.
     * HTML round-trips preserve `callout` via `data-callout-variant`/`data-callout-label`.
     * Direct `tryParseMarkdownToBlocks` turns Markdown output into `quote`, while
     * `prepareNotionImport` restores `callout` from both `[!ALERT]` and Japanese labels.
     */
    toExternalHTML(block) {
      const variant = normalizeCalloutVariant(block.props.variant);
      const info = CALLOUT_VARIANT_META[variant];
      const blockquote = document.createElement("blockquote");
      blockquote.setAttribute("data-callout-variant", variant);
      const label = document.createElement("strong");
      label.setAttribute("data-callout-label", "true");
      label.textContent = `[${info.label}] `;
      const content = document.createElement("p");
      content.appendChild(label);
      blockquote.appendChild(content);
      return { dom: blockquote, contentDOM: content };
    },
  },
);

function tocSignature(entries: readonly TocHeadingEntry[]): string {
  return JSON.stringify(entries);
}

function jumpToHeading(
  editor: {
    domElement?: HTMLElement | null;
    isEditable: boolean;
    getBlock: (id: string) => unknown;
    setTextCursorPosition: (id: string, placement: "start") => void;
    focus: () => void;
  },
  headingId: string,
): void {
  const target =
    (editor.domElement
      ? Array.from(editor.domElement.querySelectorAll<HTMLElement>("[data-id]")).find(
          (el) => el.dataset.id === headingId,
        )
      : undefined) ?? null;
  if (target) {
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reduceMotion ? "instant" : "smooth", block: "start" });
  }
  if (editor.isEditable) {
    if (!editor.getBlock(headingId)) return;
    editor.setTextCursorPosition(headingId, "start");
    editor.focus();
  } else if (target) {
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
  }
}

function renderTocEntries(
  list: HTMLOListElement,
  empty: HTMLParagraphElement,
  entries: readonly TocHeadingEntry[],
  onSelect: (headingId: string) => void,
): void {
  list.replaceChildren();
  if (entries.length === 0) {
    list.hidden = true;
    empty.hidden = false;
    return;
  }
  list.hidden = false;
  empty.hidden = true;
  for (const entry of entries) {
    const item = document.createElement("li");
    item.className = "bn-toc-item";
    item.setAttribute("data-toc-depth", String(Math.min(entry.depth, 5)));
    item.setAttribute("data-toc-level", String(entry.level));
    const button = document.createElement("button");
    button.type = "button";
    button.className = "bn-toc-link";
    button.textContent = entry.text;
    const label =
      entry.duplicateIndex > 0
        ? `${entry.text}（見出し${entry.level}・${entry.duplicateIndex + 1}）`
        : `${entry.text}（見出し${entry.level}）`;
    button.setAttribute("aria-label", label);
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
    });
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onSelect(entry.id);
    });
    item.appendChild(button);
    list.appendChild(item);
  }
}

const tableOfContentsBlockSpec = createBlockSpec(
  {
    type: "tableOfContents" as const,
    propSchema: {},
    content: "none" as const,
  },
  {
    meta: {
      selectable: true,
    },
    render(_block, editor) {
      const nav = document.createElement("nav");
      nav.className = "bn-toc";
      nav.setAttribute("data-block-type", "tableOfContents");
      nav.setAttribute("aria-label", "目次");
      nav.setAttribute("contenteditable", "false");

      const header = document.createElement("div");
      header.className = "bn-toc-header";
      const headerLabel = document.createElement("span");
      headerLabel.textContent = "目次";
      header.append(createSvgIcon("toc", 14), headerLabel);

      const list = document.createElement("ol");
      list.className = "bn-toc-list";

      const empty = document.createElement("p");
      empty.className = "bn-toc-empty";
      empty.textContent = "見出しがありません";

      nav.append(header, list, empty);

      let lastSignature: string | null = null;
      const handleJump = (headingId: string) => {
        jumpToHeading(editor, headingId);
      };
      const refresh = () => {
        const entries = extractDocumentHeadings(editor.document);
        const signature = tocSignature(entries);
        if (signature === lastSignature) return;
        lastSignature = signature;
        renderTocEntries(list, empty, entries, handleJump);
      };

      refresh();
      const unsubscribe = editor.onChange(refresh, true);

      return {
        dom: nav,
        ignoreMutation: () => true,
        destroy() {
          unsubscribe();
        },
      };
    },
    parse(el) {
      if (
        el.matches('nav[data-block-type="tableOfContents"], [data-content-type="tableOfContents"]')
      ) {
        return {};
      }
      return;
    },
    toExternalHTML() {
      const nav = document.createElement("nav");
      nav.setAttribute("data-block-type", "tableOfContents");
      nav.setAttribute("aria-label", "目次");
      nav.textContent = "目次";
      return { dom: nav };
    },
  },
);

export const editorSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    checkListItem: {
      ...checklist,
      implementation: {
        ...checklist.implementation,
        render: renderAccessibleChecklist,
      },
    },
    callout: calloutBlockSpec(),
    codeBlock: editorCodeBlockSpec,
    tableOfContents: tableOfContentsBlockSpec(),
    math: mathBlockSpec(),
    image: editorImageBlockSpec,
    video: editorVideoBlockSpec,
    audio: editorAudioBlockSpec,
    file: editorFileBlockSpec,
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    pageMention: pageMentionInlineContentSpec,
    inlineMath: inlineMathInlineContentSpec,
  },
  styleSpecs: {
    ...defaultStyleSpecs,
    suggestion: suggestionStyleSpec,
  },
});
