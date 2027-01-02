import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  add,
  pageDocument,
  reviewPageSuggestion,
  switchWorkspace,
  useVault,
} from "@/application/vault.client";
import { currentDb, registerFixtureHooks, initial, workspace } from "@/ui/ui.fixture";
import { newWorkspace } from "@veylo/crypto";

registerFixtureHooks();
const button = (name: string) => page.getByRole("button", { name, exact: true });

async function openSharedPage() {
  await workspace();
  await expect.element(button("提案モード")).not.toBeInTheDocument();
  await expect.element(button("変更提案")).not.toBeInTheDocument();
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  await add();
  await expect.element(button("提案モード")).toBeVisible();
  await expect
    .poll(() => Boolean(document.querySelector('.bn-editor[aria-label="ページ本文"]')))
    .toBe(true);
  const pageDoc = pageDocument(useVault.getState().items[0].id);
  return { shared, pageDoc };
}

function editorEl(): HTMLElement {
  const el = document.querySelector<HTMLElement>('.bn-editor[aria-label="ページ本文"]');
  if (!el) throw new Error("editor element missing");
  return el;
}

function dispatchInsertText(text: string): void {
  editorEl().dispatchEvent(
    new InputEvent("beforeinput", {
      inputType: "insertText",
      data: text,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function selectTextInFirstParagraph(startOffset: number, endOffset: number): void {
  const textNode = editorEl().querySelector("p.bn-inline-content")?.firstChild;
  if (!textNode) throw new Error("paragraph text node missing");
  const range = document.createRange();
  range.setStart(textNode, startOffset);
  range.setEnd(textNode, endOffset);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
}

it("proposes insertions, deletions, and replacements and reviews them individually and in batch", async () => {
  const { pageDoc } = await openSharedPage();
  const editor = editorEl();
  editor.focus();
  await userEvent.click(editor);
  await userEvent.type(editor, "Hello world");
  await expect.poll(() => editor.textContent).toContain("Hello world");

  // Enable suggestion mode and type an insertion.
  await button("提案モード").click();
  await expect.element(page.getByTestId("suggestion-mode-badge")).toBeVisible();
  dispatchInsertText("!");
  await expect.poll(() => editor.querySelector(".bn-suggestion-insert")?.textContent).toBe("!");

  // Select "Hello" and press Backspace -> marked as delete suggestion, committed text kept.
  selectTextInFirstParagraph(0, 5);
  await new Promise((resolve) => setTimeout(resolve, 20));
  editor.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }),
  );
  await expect.poll(() => editor.querySelector(".bn-suggestion-delete")?.textContent).toBe("Hello");
  expect(editor.textContent).toContain("Hello world!");

  // Open review dialog and verify diff + author metadata.
  await button("変更提案（2件）").click();
  const dialog = page.getByRole("dialog", { name: "変更提案" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText(/自分\s*·/u).first()).toBeVisible();
  await expect.element(dialog.getByRole("deletion")).toHaveTextContent("Hello");
  await expect.element(dialog.getByRole("insertion")).toHaveTextContent("!");

  // Accept first ("Hello" deletion) individually -> "Hello" removed.
  await dialog.getByRole("button", { name: "承認", exact: true }).first().click();
  await expect.poll(() => editor.textContent).not.toContain("Hello");
  await expect.element(button("変更提案（1件）")).toBeVisible();

  // Reject remaining ("!") insertion -> "!" removed.
  await dialog.getByRole("button", { name: "却下", exact: true }).click();
  await expect.poll(() => editor.textContent).not.toContain("!");
  await expect.element(dialog.getByText("変更提案はまだありません")).toBeVisible();

  // Close dialog, add a replacement suggestion, and batch accept.
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  selectTextInFirstParagraph(1, 6);
  await new Promise((resolve) => setTimeout(resolve, 20));
  dispatchInsertText("Veylo");
  await expect.poll(() => editor.querySelector(".bn-suggestion-insert")?.textContent).toBe("Veylo");

  await button("変更提案（1件）").click();
  await dialog.getByRole("button", { name: "すべて承認", exact: true }).click();
  await expect.poll(() => editor.textContent).toContain("Veylo");
  expect(editor.querySelector(".bn-suggestion-insert, .bn-suggestion-delete")).toBeNull();
  expect(pageDoc.doc.getXmlFragment("body").toJSON()).toContain("Veylo");

  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  dispatchInsertText(" draft");
  await expect
    .poll(() => editor.querySelector(".bn-suggestion-insert")?.textContent)
    .toBe(" draft");
  await button("変更提案（1件）").click();
  await dialog.getByRole("button", { name: "すべて却下", exact: true }).click();
  await expect.poll(() => editor.textContent).not.toContain(" draft");
});

it("allows viewers to inspect suggestions while hiding edit and review controls", async () => {
  const { shared, pageDoc } = await openSharedPage();
  const editor = editorEl();
  await userEvent.click(editor);
  await userEvent.type(editor, "Base");
  await expect.poll(() => editor.textContent).toContain("Base");

  await button("提案モード").click();
  dispatchInsertText(" edit");
  await expect.poll(() => editor.querySelector(".bn-suggestion-insert")?.textContent).toBe(" edit");

  // Switch current workspace role to viewer.
  useVault.setState({
    workspaces: [{ ...shared, name: "Team", ownerId: crypto.randomUUID(), role: "viewer" }],
  });

  await expect.element(button("提案モード")).not.toBeInTheDocument();
  await button("変更提案（1件）").click();
  await expect.element(page.getByTestId("suggestion-entry")).toBeVisible();
  await expect.element(button("承認")).not.toBeInTheDocument();
  await expect.element(button("却下")).not.toBeInTheDocument();
  await expect.element(button("すべて承認")).not.toBeInTheDocument();
  await expect.element(button("すべて却下")).not.toBeInTheDocument();
  expect(() => reviewPageSuggestion(pageDoc, { decision: "accept" })).toThrow(
    "このページの変更提案を操作できません",
  );
});
