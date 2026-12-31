import { createBlockSpec } from "@blocknote/core";
import { observeEditable } from "@/application/pages/editor-code-block.client";
import { registerMathBlockOpener } from "@/application/pages/editor-math-state.client";
import {
  MATH_BLOCK_TYPE,
  MAX_MATH_LATEX_LENGTH,
  normalizeMathLatex,
} from "@/application/pages/math-model";
import { type MathRenderResult, scheduleMathRender } from "@/application/pages/math-render.client";

const EMPTY_BLOCK_EDIT_PLACEHOLDER = "数式を入力…";
const EMPTY_BLOCK_READONLY_PLACEHOLDER = "空の数式";
const STOP_PROSEMIRROR_EVENTS = [
  "keypress",
  "keyup",
  "beforeinput",
  "paste",
  "copy",
  "cut",
  "mousedown",
] as const;

type MathBlockEditor = {
  isEditable: boolean;
  domElement?: HTMLElement | null;
  updateBlock: (id: string, update: { props: { latex: string } }) => void;
};

type MathBlockState = {
  committedLatex: string;
  editing: boolean;
  renderVersion: number;
  destroyed: boolean;
  blurFrame: number | null;
};

function isImeKeyEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.key === "Process" || Reflect.get(event, "keyCode") === 229;
}

function stopProseMirrorEvent(event: Event): void {
  event.stopPropagation();
}

function parseMathBlockElement(el: HTMLElement): { latex: string } | undefined {
  if (
    !el.matches(
      'figure[data-block-type="math"], div[data-block-type="math"], p[data-block-type="math"], [data-content-type="math"]',
    )
  ) {
    return;
  }
  const attrLatex = el.getAttribute("data-latex");
  if (attrLatex !== null) return { latex: normalizeMathLatex(attrLatex) };
  const raw = el.textContent.trim();
  const unwrapped =
    raw.startsWith("$$") && raw.endsWith("$$") && raw.length >= 4 ? raw.slice(2, -2).trim() : raw;
  return { latex: normalizeMathLatex(unwrapped) };
}

function createMathBlockElements() {
  const root = document.createElement("figure");
  root.className = "bn-math-block";
  root.setAttribute("data-block-type", MATH_BLOCK_TYPE);
  root.setAttribute("contenteditable", "false");

  const displayBtn = document.createElement("button");
  displayBtn.type = "button";
  displayBtn.className = "bn-math-display";

  const srLabel = document.createElement("span");
  srLabel.className = "bn-visually-hidden";

  const output = document.createElement("span");
  output.className = "bn-math-output";

  const placeholder = document.createElement("span");
  placeholder.className = "bn-math-placeholder";
  displayBtn.append(srLabel, output, placeholder);

  const editorPanel = document.createElement("div");
  editorPanel.className = "bn-math-editor";
  editorPanel.hidden = true;

  const textarea = document.createElement("textarea");
  textarea.className = "bn-math-input";
  textarea.rows = 3;
  textarea.maxLength = MAX_MATH_LATEX_LENGTH;
  textarea.spellcheck = false;
  textarea.autocomplete = "off";
  textarea.setAttribute("autocapitalize", "off");
  textarea.setAttribute("aria-label", "LaTeX 数式");
  textarea.placeholder = "例: E = mc^2";

  const errorEl = document.createElement("p");
  errorEl.className = "bn-math-error";
  errorEl.setAttribute("role", "status");
  errorEl.setAttribute("aria-live", "polite");
  errorEl.hidden = true;

  const actions = document.createElement("div");
  actions.className = "bn-math-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "bn-math-action-btn";
  cancelBtn.textContent = "キャンセル";

  const doneBtn = document.createElement("button");
  doneBtn.type = "button";
  doneBtn.className = "bn-math-action-btn bn-math-action-primary";
  doneBtn.textContent = "完了";

  actions.append(cancelBtn, doneBtn);
  editorPanel.append(textarea, errorEl, actions);
  root.append(displayBtn, editorPanel);

  return {
    root,
    displayBtn,
    srLabel,
    output,
    placeholder,
    editorPanel,
    textarea,
    errorEl,
    cancelBtn,
    doneBtn,
  };
}

type MathBlockElements = ReturnType<typeof createMathBlockElements>;

function applyMathRenderStatus(
  elements: MathBlockElements,
  result: MathRenderResult,
  editable: boolean,
): void {
  const isEmpty = result.status === "empty";
  elements.output.hidden = isEmpty;
  elements.placeholder.hidden = !isEmpty;
  elements.placeholder.textContent = editable
    ? EMPTY_BLOCK_EDIT_PLACEHOLDER
    : EMPTY_BLOCK_READONLY_PLACEHOLDER;
  if (result.status === "error") {
    elements.errorEl.textContent = result.message;
    elements.errorEl.hidden = false;
    elements.root.setAttribute("data-math-error", "true");
    return;
  }
  elements.errorEl.textContent = "";
  elements.errorEl.hidden = true;
  elements.root.removeAttribute("data-math-error");
}

function syncBlockDisplayAccessibility(
  elements: MathBlockElements,
  latex: string,
  editable: boolean,
  editing: boolean,
): void {
  elements.root.setAttribute("data-latex", latex);
  elements.root.setAttribute("data-math-editing", editing ? "true" : "false");
  elements.displayBtn.disabled = !editable;
  elements.displayBtn.setAttribute("aria-expanded", String(editing));
  elements.srLabel.textContent = latex ? (editable ? "数式を編集: " : "数式: ") : "";
  if (editable) elements.displayBtn.removeAttribute("tabindex");
  else elements.displayBtn.setAttribute("tabindex", "-1");
}

function renderBlockExpression(
  elements: MathBlockElements,
  state: MathBlockState,
  editor: MathBlockEditor,
  latex: string,
): void {
  const version = ++state.renderVersion;
  scheduleMathRender(elements.output, latex, {
    displayMode: true,
    isStale: () => state.destroyed || version !== state.renderVersion,
    onResult: (result) => applyMathRenderStatus(elements, result, editor.isEditable),
  });
}

function createDraftActions(
  blockId: string,
  elements: MathBlockElements,
  state: MathBlockState,
  editor: MathBlockEditor,
) {
  const cancelBlurFrame = () => {
    if (state.blurFrame !== null) {
      window.cancelAnimationFrame(state.blurFrame);
      state.blurFrame = null;
    }
  };
  const closeEditor = (restoreFocus: boolean) => {
    cancelBlurFrame();
    if (!state.editing) return;
    state.editing = false;
    elements.editorPanel.hidden = true;
    syncBlockDisplayAccessibility(elements, state.committedLatex, editor.isEditable, false);
    if (restoreFocus && !elements.displayBtn.disabled) elements.displayBtn.focus();
  };
  const commitDraft = (restoreFocus: boolean) => {
    if (!state.editing || !editor.isEditable) {
      closeEditor(false);
      return;
    }
    const nextLatex = normalizeMathLatex(elements.textarea.value);
    const changed = nextLatex !== state.committedLatex;
    state.committedLatex = nextLatex;
    closeEditor(restoreFocus);
    renderBlockExpression(elements, state, editor, state.committedLatex);
    if (changed) editor.updateBlock(blockId, { props: { latex: nextLatex } });
  };
  const cancelDraft = (restoreFocus: boolean) => {
    if (!state.editing) return;
    elements.textarea.value = state.committedLatex;
    closeEditor(restoreFocus);
    renderBlockExpression(elements, state, editor, state.committedLatex);
  };
  const openEditor = () => {
    if (!editor.isEditable || state.destroyed) return;
    cancelBlurFrame();
    state.editing = true;
    elements.textarea.value = state.committedLatex;
    elements.editorPanel.hidden = false;
    syncBlockDisplayAccessibility(elements, state.committedLatex, editor.isEditable, true);
    renderBlockExpression(elements, state, editor, state.committedLatex);
    elements.textarea.focus();
    const end = elements.textarea.value.length;
    elements.textarea.setSelectionRange(end, end);
  };
  return { cancelBlurFrame, commitDraft, cancelDraft, openEditor };
}

function bindMathBlockEvents(
  elements: MathBlockElements,
  state: MathBlockState,
  editor: MathBlockEditor,
  actions: ReturnType<typeof createDraftActions>,
) {
  const onDisplayClick = (event: MouseEvent) => {
    event.stopPropagation();
    if (!editor.isEditable) return;
    if (state.editing) actions.commitDraft(true);
    else actions.openEditor();
  };
  const onInput = () => {
    renderBlockExpression(elements, state, editor, elements.textarea.value);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    event.stopPropagation();
    if (isImeKeyEvent(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      actions.cancelDraft(true);
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      actions.commitDraft(true);
    }
  };
  const onFocusOut = (event: FocusEvent) => {
    if (!state.editing) return;
    if (event.relatedTarget instanceof Node && elements.root.contains(event.relatedTarget)) return;
    actions.cancelBlurFrame();
    state.blurFrame = window.requestAnimationFrame(() => {
      state.blurFrame = null;
      if (state.destroyed || !state.editing) return;
      const active = document.activeElement;
      if (active instanceof Node && elements.root.contains(active)) return;
      actions.commitDraft(false);
    });
  };
  const onFlush = () => {
    if (state.editing) actions.commitDraft(false);
  };
  const onCancelClick = (event: MouseEvent) => {
    event.stopPropagation();
    actions.cancelDraft(true);
  };
  const onDoneClick = (event: MouseEvent) => {
    event.stopPropagation();
    actions.commitDraft(true);
  };
  for (const name of STOP_PROSEMIRROR_EVENTS) {
    elements.editorPanel.addEventListener(name, stopProseMirrorEvent);
  }
  elements.displayBtn.addEventListener("click", onDisplayClick);
  elements.textarea.addEventListener("input", onInput);
  elements.textarea.addEventListener("keydown", onKeyDown);
  elements.cancelBtn.addEventListener("click", onCancelClick);
  elements.doneBtn.addEventListener("click", onDoneClick);
  elements.root.addEventListener("focusout", onFocusOut);
  window.addEventListener("veylo:flush", onFlush);

  return () => {
    window.removeEventListener("veylo:flush", onFlush);
    for (const name of STOP_PROSEMIRROR_EVENTS) {
      elements.editorPanel.removeEventListener(name, stopProseMirrorEvent);
    }
    elements.displayBtn.removeEventListener("click", onDisplayClick);
    elements.textarea.removeEventListener("input", onInput);
    elements.textarea.removeEventListener("keydown", onKeyDown);
    elements.cancelBtn.removeEventListener("click", onCancelClick);
    elements.doneBtn.removeEventListener("click", onDoneClick);
    elements.root.removeEventListener("focusout", onFocusOut);
  };
}

function createMathBlockController(blockId: string, initialLatex: string, editor: MathBlockEditor) {
  const elements = createMathBlockElements();
  const state: MathBlockState = {
    committedLatex: normalizeMathLatex(initialLatex),
    editing: false,
    renderVersion: 0,
    destroyed: false,
    blurFrame: null,
  };
  const actions = createDraftActions(blockId, elements, state, editor);
  const unbind = bindMathBlockEvents(elements, state, editor, actions);

  syncBlockDisplayAccessibility(elements, state.committedLatex, editor.isEditable, false);
  renderBlockExpression(elements, state, editor, state.committedLatex);

  const stopEditable = observeEditable(editor, elements.root, () => {
    if (!editor.isEditable && state.editing) actions.cancelDraft(false);
    syncBlockDisplayAccessibility(elements, state.committedLatex, editor.isEditable, state.editing);
    renderBlockExpression(
      elements,
      state,
      editor,
      state.editing ? elements.textarea.value : state.committedLatex,
    );
  });
  const unregisterOpener = registerMathBlockOpener(editor, blockId, actions.openEditor);

  return {
    dom: elements.root,
    updateLatex(nextRaw: unknown) {
      state.committedLatex = normalizeMathLatex(nextRaw);
      if (!editor.isEditable && state.editing) actions.cancelDraft(false);
      if (!state.editing) {
        syncBlockDisplayAccessibility(elements, state.committedLatex, editor.isEditable, false);
        renderBlockExpression(elements, state, editor, state.committedLatex);
      }
    },
    destroy() {
      state.destroyed = true;
      actions.cancelBlurFrame();
      unregisterOpener();
      stopEditable();
      unbind();
    },
  };
}

export const mathBlockSpec = createBlockSpec(
  {
    type: MATH_BLOCK_TYPE,
    propSchema: {
      latex: { default: "" },
    },
    content: "none" as const,
  },
  {
    meta: { selectable: true },
    render(block, editor) {
      const controller = createMathBlockController(block.id, block.props.latex, editor);
      return {
        dom: controller.dom,
        update(node) {
          if (node.type.name !== MATH_BLOCK_TYPE) return false;
          controller.updateLatex(node.attrs.latex);
          return true;
        },
        ignoreMutation: () => true,
        destroy() {
          controller.destroy();
        },
      };
    },
    parse(el) {
      return parseMathBlockElement(el);
    },
    toExternalHTML(block) {
      const latex = normalizeMathLatex(block.props.latex);
      const container = document.createElement("figure");
      container.setAttribute("data-block-type", MATH_BLOCK_TYPE);
      container.setAttribute("data-latex", latex);
      container.textContent = latex ? `$$\n${latex}\n$$` : "$$";
      return { dom: container };
    },
  },
);
