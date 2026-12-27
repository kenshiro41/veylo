import { BlockNoteEditor } from "@blocknote/core";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";

it("names checklist items from their current text or an empty-item fallback", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const editor = BlockNoteEditor.create({
    schema: editorSchema,
    initialContent: [
      { id: "empty-task", type: "checkListItem" },
      { id: "named-task", type: "checkListItem", content: "別のタスク" },
    ],
  });
  try {
    editor.mount(container);
    const empty = page.getByRole("checkbox", { name: "空のチェック項目", exact: true });
    const other = page.getByRole("checkbox", { name: "別のタスク", exact: true });
    await expect.element(empty).toBeVisible();
    await expect.element(empty).not.toHaveAttribute("aria-labelledby");
    await expect.element(other).toBeVisible();

    editor.setTextCursorPosition("empty-task");
    editor.insertInlineContent("新しいタスク");
    const named = page.getByRole("checkbox", { name: "新しいタスク", exact: true });
    await expect.element(named).toBeVisible();
    await expect.element(empty).not.toBeInTheDocument();

    editor.setTextCursorPosition("empty-task", "end");
    editor.insertInlineContent("の続き");
    const renamed = page.getByRole("checkbox", { name: "新しいタスクの続き", exact: true });
    await expect.element(renamed).toBeVisible();
    await expect.element(named).not.toBeInTheDocument();
    await renamed.click();
    await expect.element(renamed).toBeChecked();

    editor.updateBlock("empty-task", { content: "   " });
    await expect.element(empty).toBeChecked();
    await expect.element(empty).not.toHaveAttribute("aria-labelledby");
    editor.updateBlock("empty-task", { content: [] });
    await expect.element(empty).toBeVisible();
    await expect.element(empty).not.toHaveAttribute("aria-labelledby");
    await expect.element(other).not.toBeChecked();

    editor.isEditable = false;
    await expect.element(empty).toBeDisabled();
    await expect.element(other).toBeDisabled();
    editor.isEditable = true;
    await expect.element(empty).toBeEnabled();
    await expect.element(other).toBeEnabled();
  } finally {
    editor.unmount();
    container.remove();
  }
});
