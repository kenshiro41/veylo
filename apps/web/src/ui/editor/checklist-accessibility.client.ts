import { BlockNoteSchema, defaultBlockSpecs } from "@blocknote/core";
import { requireValue } from "@veylo/shared";

const checklist = defaultBlockSpecs.checkListItem;
const renderChecklist = requireValue(checklist.implementation.render);

const renderAccessibleChecklist: typeof renderChecklist = function (block, editor) {
  const view = renderChecklist.call(this, block, editor);
  const checkbox = requireValue(view.dom.querySelector('input[type="checkbox"]'));
  const content = requireValue(view.contentDOM);
  content.id = `checklist-${crypto.randomUUID()}`;
  checkbox.setAttribute("aria-label", "空のチェック項目");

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

  return {
    ...view,
    ignoreMutation(mutation) {
      if (
        mutation.type === "attributes" &&
        mutation.target === checkbox &&
        mutation.attributeName === "aria-labelledby"
      ) {
        return true;
      }
      return view.ignoreMutation?.(mutation) ?? false;
    },
    destroy() {
      observer.disconnect();
      view.destroy?.();
    },
  };
};

export const editorSchema = BlockNoteSchema.create<typeof defaultBlockSpecs>({
  blockSpecs: {
    ...defaultBlockSpecs,
    checkListItem: {
      ...checklist,
      implementation: {
        ...checklist.implementation,
        render: renderAccessibleChecklist,
      },
    },
  },
});
