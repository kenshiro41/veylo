import { createInlineContentSpec } from "@blocknote/core";
import { observeEditable } from "@/application/pages/editor-code-block.client";
import { openInlineMathEdit } from "@/application/pages/editor-math-state.client";
import { INLINE_MATH_TYPE, normalizeMathLatex } from "@/application/pages/math-model";
import { type MathRenderResult, scheduleMathRender } from "@/application/pages/math-render.client";

const EMPTY_INLINE_PLACEHOLDER = "数式";

type InlineMathEditorLike = {
  isEditable: boolean;
  domElement?: HTMLElement | null;
  prosemirrorView?: {
    posAtDOM: (node: Node, offset: number) => number;
    state: { doc: { nodeAt: (pos: number) => { type: { name: string } } | null } };
  };
};

function parseInlineMathElement(el: HTMLElement): { latex: string } | undefined {
  if (!el.matches('span[data-inline-math], [data-inline-content-type="inlineMath"]')) {
    return;
  }
  const attrLatex = el.getAttribute("data-latex");
  if (attrLatex !== null) return { latex: normalizeMathLatex(attrLatex) };
  const raw = el.textContent.trim();
  const unwrapped =
    raw.startsWith("$") && raw.endsWith("$") && raw.length >= 2 ? raw.slice(1, -1).trim() : raw;
  return { latex: normalizeMathLatex(unwrapped) };
}

function findInlineMathPos(editor: InlineMathEditorLike, root: HTMLElement): number | null {
  const view = editor.prosemirrorView;
  if (!view) return null;
  try {
    const rawPos = view.posAtDOM(root, 0);
    for (const candidate of [rawPos, rawPos - 1, rawPos + 1]) {
      if (candidate >= 0 && view.state.doc.nodeAt(candidate)?.type.name === INLINE_MATH_TYPE) {
        return candidate;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function preventMouseDown(event: MouseEvent): void {
  event.preventDefault();
}

function syncInlineMathAccessibility(
  trigger: HTMLButtonElement,
  srLabel: HTMLSpanElement,
  latex: string,
  editable: boolean,
): void {
  trigger.disabled = !editable;
  srLabel.textContent = latex
    ? editable
      ? "インライン数式を編集: "
      : "数式: "
    : editable
      ? "インライン数式を編集: "
      : "空の";
  if (editable) trigger.removeAttribute("tabindex");
  else trigger.setAttribute("tabindex", "-1");
}

function applyInlineResult(
  root: HTMLSpanElement,
  output: HTMLSpanElement,
  placeholder: HTMLSpanElement,
  result: MathRenderResult,
): void {
  const empty = result.status === "empty";
  output.hidden = empty;
  placeholder.hidden = !empty;
  if (result.status === "error") root.setAttribute("data-math-error", "true");
  else root.removeAttribute("data-math-error");
}

function renderInlineMathDom(latexRaw: unknown, editor: InlineMathEditorLike) {
  const root = document.createElement("span");
  root.className = "bn-inline-math";
  root.setAttribute("data-inline-math", "true");
  root.setAttribute("contenteditable", "false");

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "bn-inline-math-trigger";

  const srLabel = document.createElement("span");
  srLabel.className = "bn-visually-hidden";

  const output = document.createElement("span");
  output.className = "bn-inline-math-output";

  const placeholder = document.createElement("span");
  placeholder.className = "bn-inline-math-placeholder";
  placeholder.textContent = EMPTY_INLINE_PLACEHOLDER;

  trigger.append(srLabel, output, placeholder);
  root.appendChild(trigger);

  const latex = normalizeMathLatex(latexRaw);
  root.setAttribute("data-latex", latex);
  let destroyed = false;

  const syncEditable = () =>
    syncInlineMathAccessibility(trigger, srLabel, latex, editor.isEditable);
  syncEditable();

  scheduleMathRender(output, latex, {
    displayMode: false,
    isStale: () => destroyed,
    onResult: (result) => applyInlineResult(root, output, placeholder, result),
  });

  const handleClick = (event: MouseEvent) => {
    event.stopPropagation();
    if (!editor.isEditable) return;
    const pos = findInlineMathPos(editor, root);
    if (pos !== null) openInlineMathEdit(editor, { anchor: trigger, pos, latex });
  };

  trigger.addEventListener("mousedown", preventMouseDown);
  trigger.addEventListener("click", handleClick);
  const stopEditable = observeEditable(editor, root, syncEditable);

  return {
    dom: root,
    destroy() {
      destroyed = true;
      stopEditable();
      trigger.removeEventListener("mousedown", preventMouseDown);
      trigger.removeEventListener("click", handleClick);
    },
  };
}

const baseInlineMathSpec = createInlineContentSpec(
  {
    type: INLINE_MATH_TYPE,
    propSchema: {
      latex: { default: "" },
    },
    content: "none" as const,
  },
  {
    render(inlineContent, _updateInlineContent, editor) {
      return renderInlineMathDom(inlineContent.props.latex, editor);
    },
    parse(el) {
      return parseInlineMathElement(el);
    },
    toExternalHTML(inlineContent) {
      const latex = normalizeMathLatex(inlineContent.props.latex);
      const span = document.createElement("span");
      span.setAttribute("data-inline-math", "true");
      span.setAttribute("data-latex", latex);
      span.textContent = latex ? `$${latex}$` : "$";
      return { dom: span };
    },
  },
);

export const inlineMathInlineContentSpec: typeof baseInlineMathSpec = {
  ...baseInlineMathSpec,
  implementation: {
    ...baseInlineMathSpec.implementation,
    node: baseInlineMathSpec.implementation.node.extend({
      parseHTML() {
        return (this.parent?.() ?? []).map((rule) => ({ ...rule, priority: 100 }));
      },
    }),
  },
};
