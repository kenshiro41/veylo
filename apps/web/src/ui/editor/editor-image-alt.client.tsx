import {
  useBlockNoteEditor,
  useComponentsContext,
  useEditorState,
  usePortalElement,
} from "@blocknote/react";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { getSelectedAttachmentBlock } from "@/ui/editor/editor-attachment-toolbar.client";
import { type VeyloEditor } from "@/ui/editor/editor-commands.client";
import { Icon } from "@/ui/primitives/icon";
import floatingStyles from "@/ui/editor/editor-floating-ui.module.css";

type AltTarget = { id: string; alt: string };

function useImageAltHandlers(
  editor: VeyloEditor,
  target: AltTarget | undefined,
  draft: string,
  state: {
    setOpenTargetId: (next: string | null) => void;
    setDraft: (next: string) => void;
  },
) {
  const close = () => {
    state.setOpenTargetId(null);
    editor.focus();
  };
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen && target) {
      state.setDraft(target.alt);
      state.setOpenTargetId(target.id);
      return;
    }
    close();
  };
  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    state.setDraft(event.currentTarget.value);
  };
  const handleSubmit = () => {
    if (!target) return;
    editor.updateBlock(target.id, { type: "image", props: { alt: draft.trim() } });
    close();
  };
  const handleClear = () => {
    if (!target) return;
    editor.updateBlock(target.id, { type: "image", props: { alt: "" } });
    state.setDraft("");
    close();
  };
  const handleCancel = () => {
    if (target) state.setDraft(target.alt);
    close();
  };
  return { handleOpenChange, handleChange, handleSubmit, handleClear, handleCancel };
}

/** Toolbar button opening a popover form to edit or clear alternative text (`alt`) on an image block. */
export function EditorImageAltButton() {
  const ui = useComponentsContext();
  const portalElement = usePortalElement();
  const editor: VeyloEditor = useBlockNoteEditor();
  const inputRef = useRef<HTMLInputElement>(null);
  const [openTargetId, setOpenTargetId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");

  const target = useEditorState({
    editor,
    selector: (): AltTarget | undefined => {
      if (!editor.isEditable) return;
      const block = getSelectedAttachmentBlock(editor);
      if (!block || block.type !== "image" || !block.url) return;
      return { id: block.id, alt: block.alt ?? "" };
    },
  });

  const open = target !== undefined && openTargetId === target.id;
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const { handleOpenChange, handleChange, handleSubmit, handleClear, handleCancel } =
    useImageAltHandlers(editor, target, draft, { setOpenTargetId, setDraft });

  if (!ui || !target) return null;

  const label = "代替テキスト（alt）";

  return (
    <ui.Generic.Popover.Root
      open={open}
      onOpenChange={handleOpenChange}
      portalElement={portalElement}
    >
      <ui.Generic.Popover.Trigger>
        <ui.FormattingToolbar.Button
          className="bn-toolbar-button"
          mainTooltip={label}
          label={label}
          isSelected={Boolean(target.alt)}
          icon={<Icon name="altText" size={16} />}
        />
      </ui.Generic.Popover.Trigger>
      <ui.Generic.Popover.Content
        className="bn-popover-content bn-form-popover"
        variant="form-popover"
      >
        <ui.Generic.Form.Root
          onSubmit={handleSubmit}
          submitButton={
            <div className={floatingStyles.altFormActions}>
              <button
                type="button"
                className="bn-ak-button bn-ak-secondary"
                disabled={!target.alt && !draft}
                onClick={handleClear}
              >
                クリア
              </button>
              <button type="button" className="bn-ak-button bn-ak-secondary" onClick={handleCancel}>
                キャンセル
              </button>
              <button type="submit" className="bn-ak-button bn-ak-secondary" data-selected="true">
                保存
              </button>
            </div>
          }
        >
          <ui.Generic.Form.TextInput
            ref={inputRef}
            name="image-alt"
            label={label}
            icon={<Icon name="altText" size={16} />}
            value={draft}
            autoComplete="off"
            placeholder="代替テキストを入力"
            onChange={handleChange}
          />
        </ui.Generic.Form.Root>
      </ui.Generic.Popover.Content>
    </ui.Generic.Popover.Root>
  );
}
