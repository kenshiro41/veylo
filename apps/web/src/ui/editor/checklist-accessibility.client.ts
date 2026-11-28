import { BlockNoteSchema, defaultBlockSpecs } from "@blocknote/core";
import { requireValue } from "@veylo/shared";

const checklist = defaultBlockSpecs.checkListItem;
const renderChecklist = requireValue(checklist.implementation.render);

export const editorSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    checkListItem: {
      ...checklist,
      implementation: {
        ...checklist.implementation,
        render(block, editor) {
          const view = renderChecklist.call(this, block, editor);
          const checkbox = requireValue(view.dom.querySelector('input[type="checkbox"]'));
          const content = requireValue(view.contentDOM);
          content.id = `checklist-${crypto.randomUUID()}`;
          checkbox.setAttribute("aria-labelledby", content.id);
          checkbox.setAttribute("aria-label", "空のチェック項目");
          return view;
        },
      },
    },
  },
});
