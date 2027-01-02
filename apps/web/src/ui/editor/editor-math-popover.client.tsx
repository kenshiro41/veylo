import { useBlockNoteEditor, usePortalElement } from "@blocknote/react";
import {
  type ChangeEvent,
  type KeyboardEvent,
  type MouseEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
  type ActiveInlineMathEdit,
  closeInlineMathEdit,
  getInlineMathEdit,
  subscribeInlineMathEdit,
} from "@/application/pages/editor-math-state.client";
import {
  MAX_MATH_LATEX_LENGTH,
  createInlineMathContent,
  normalizeMathLatex,
} from "@/application/pages/math-model";
import { scheduleMathRender } from "@/application/pages/math-render.client";
import {
  closeEditorInsertMenu,
  type EditorInsertMenuState,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { closeAndRestoreInsertFocus } from "@/ui/editor/editor-insert-combobox.client";
import {
  applyPopoverPosition,
  isExpectedInlineMathNode,
  useAnchoredDismiss,
  useEditInlineMathCallbacks,
} from "@/ui/editor/editor-math-popover-anchor.client";
import styles from "@/ui/editor/editor-math.module.css";

type InlineMathInsertState = Extract<EditorInsertMenuState, { kind: "inline_math" }>;

function isImeKeyEvent(event: KeyboardEvent): boolean {
  return (
    event.nativeEvent.isComposing ||
    event.key === "Process" ||
    Reflect.get(event.nativeEvent, "keyCode") === 229
  );
}

function acceptsInlineAtoms(
  editor: VeyloEditor,
  blockType: keyof VeyloEditor["schema"]["blockSchema"],
): boolean {
  return editor.schema.blockSchema[blockType].content === "inline" && blockType !== "codeBlock";
}

function isEmptyInlineBlock(
  block: ReturnType<VeyloEditor["getTextCursorPosition"]>["block"],
): boolean {
  return Array.isArray(block.content) && block.content.length === 0;
}

/** Insert inline math at cursor or as a paragraph after targetBlockId in one undo step. */
function commitEditorInlineMathInsert(
  editor: VeyloEditor,
  latex: string,
  targetBlockId: string,
  mode: "after" | "inline",
): void {
  const target = editor.getBlock(targetBlockId);
  if (!target) return;
  const mathAtom = createInlineMathContent(latex);
  if (!mathAtom.props.latex.trim()) return;
  if (mode === "inline") {
    if (editor.getTextCursorPosition().block.id !== target.id) return;
    if (acceptsInlineAtoms(editor, target.type)) {
      editor.insertInlineContent([mathAtom, " "]);
      editor.focus();
      return;
    }
  }
  if (mode === "after" && acceptsInlineAtoms(editor, target.type) && isEmptyInlineBlock(target)) {
    editor.updateBlock(target, { content: [mathAtom, " "] });
    editor.setTextCursorPosition(target, "end");
    editor.focus();
    return;
  }
  const [inserted] = editor.insertBlocks(
    [{ type: "paragraph", content: [mathAtom, " "] }],
    target,
    "after",
  );
  editor.setTextCursorPosition(inserted, "end");
  editor.focus();
}

function useLiveMathPreview(value: string) {
  const previewRef = useRef<HTMLDivElement | null>(null);
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    const container = previewRef.current;
    if (!container) return;
    let active = true;
    scheduleMathRender(container, value, {
      displayMode: false,
      isStale: () => !active,
      onResult: (result) => setErrorMessage(result.status === "error" ? result.message : ""),
    });
    return () => {
      active = false;
    };
  }, [value]);

  return { previewRef, errorMessage };
}

function useInlineMathFormHandlers({
  value,
  setValue,
  onCommit,
  onCancel,
}: {
  value: string;
  setValue: (next: string) => void;
  onCommit: (latex: string) => void;
  onCancel: () => void;
}) {
  const composingRef = useRef(false);
  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    setValue(event.target.value);
  };
  const handleCompStart = () => {
    composingRef.current = true;
  };
  const handleCompEnd = () => {
    composingRef.current = false;
  };
  const handleSubmit = () => {
    const normalized = normalizeMathLatex(value);
    if (!normalized.trim()) return;
    onCommit(normalized);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (composingRef.current || isImeKeyEvent(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      handleSubmit();
    }
  };
  return { handleChange, handleCompStart, handleCompEnd, handleSubmit, handleKeyDown };
}

function InlineMathForm({
  initialLatex,
  submitLabel,
  onCommit,
  onCancel,
  onDelete,
}: {
  initialLatex: string;
  submitLabel: string;
  onCommit: (latex: string) => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const [value, setValue] = useState(initialLatex);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { previewRef, errorMessage } = useLiveMathPreview(value);
  const { handleChange, handleCompStart, handleCompEnd, handleSubmit, handleKeyDown } =
    useInlineMathFormHandlers({ value, setValue, onCommit, onCancel });

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);

  return (
    <dialog
      open
      className={`bn-ak-menu bn-math-popover ${styles.mathPopover}`}
      aria-label="インライン数式"
      data-testid="inline-math-popover"
    >
      <div className="bn-math-popover-preview" aria-hidden="true">
        <div ref={previewRef} className="bn-math-popover-output" />
        {!value.trim() ? <span className="bn-math-placeholder">プレビュー</span> : null}
      </div>
      <input
        ref={inputRef}
        type="text"
        value={value}
        maxLength={MAX_MATH_LATEX_LENGTH}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        aria-label="インライン LaTeX 数式"
        placeholder="例: E = mc^2"
        className="bn-math-popover-input"
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onCompositionStart={handleCompStart}
        onCompositionEnd={handleCompEnd}
      />
      <output className="bn-math-error" hidden={!errorMessage}>
        {errorMessage}
      </output>
      <div className="bn-math-actions">
        {onDelete ? (
          <button
            type="button"
            className="bn-math-action-btn bn-math-action-danger"
            onClick={onDelete}
          >
            削除
          </button>
        ) : null}
        <button type="button" className="bn-math-action-btn" onClick={onCancel}>
          キャンセル
        </button>
        <button
          type="button"
          className="bn-math-action-btn bn-math-action-primary"
          disabled={!value.trim()}
          onClick={handleSubmit}
        >
          {submitLabel}
        </button>
      </div>
    </dialog>
  );
}

function useInsertInlineMathCallbacks(editor: VeyloEditor, state: InlineMathInsertState) {
  const handleCommit = (latex: string) => {
    commitEditorInlineMathInsert(editor, latex, state.targetBlockId, state.mode);
    closeEditorInsertMenu(editor);
  };
  const handleCancel = () => {
    closeAndRestoreInsertFocus(editor, state.returnFocusTo);
  };
  return { handleCommit, handleCancel };
}

/** Popover view rendered inside EditorInsertMenuController when inserting inline math. */
export function EditorInlineMathInsertView({
  editor,
  state,
}: {
  editor: VeyloEditor;
  state: InlineMathInsertState;
}) {
  const { handleCommit, handleCancel } = useInsertInlineMathCallbacks(editor, state);
  return (
    <InlineMathForm
      initialLatex=""
      submitLabel="挿入"
      onCommit={handleCommit}
      onCancel={handleCancel}
    />
  );
}

function preventPopoverMouseDown(event: MouseEvent<HTMLDivElement>) {
  if (!(event.target instanceof HTMLInputElement)) {
    event.preventDefault();
  }
}

function AnchoredInlineMathPopover({
  editor,
  edit,
}: {
  editor: VeyloEditor;
  edit: ActiveInlineMathEdit;
}) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const trackedPosRef = useRef(edit.pos);
  const { handleCommit, handleCancel, handleDelete } = useEditInlineMathCallbacks(
    editor,
    edit,
    trackedPosRef,
  );
  useAnchoredDismiss(editor, edit, wrapperRef, trackedPosRef);

  useLayoutEffect(() => {
    trackedPosRef.current = edit.pos;
    if (!edit.anchor.isConnected || !isExpectedInlineMathNode(editor, edit.pos, edit.latex)) {
      closeInlineMathEdit(editor);
    }
  }, [edit, editor]);

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const sync = () => applyPopoverPosition(wrapper, edit.anchor);
    sync();
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, { capture: true, passive: true });
    window.visualViewport?.addEventListener("resize", sync);
    window.visualViewport?.addEventListener("scroll", sync);
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : undefined;
    resizeObserver?.observe(wrapper);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
      window.visualViewport?.removeEventListener("resize", sync);
      window.visualViewport?.removeEventListener("scroll", sync);
    };
  }, [edit.anchor]);

  return (
    <div
      ref={wrapperRef}
      className={`bn-math-popover-anchor ${styles.mathPopoverAnchor}`}
      onMouseDownCapture={preventPopoverMouseDown}
    >
      <InlineMathForm
        key={`${edit.pos}-${edit.latex}`}
        initialLatex={edit.latex}
        submitLabel="完了"
        onCommit={handleCommit}
        onCancel={handleCancel}
        onDelete={handleDelete}
      />
    </div>
  );
}

/** Portal-mounted controller for editing or removing an existing inlineMath chip on click. */
export function EditorInlineMathController() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const portalElement = usePortalElement();
  const subscribe = (listener: () => void) => subscribeInlineMathEdit(editor, listener);
  const getSnapshot = () => getInlineMathEdit(editor);
  const edit = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  if (!edit || !editor.isEditable) return null;
  const host = portalElement ?? document.body;
  return createPortal(<AnchoredInlineMathPopover editor={editor} edit={edit} />, host);
}
