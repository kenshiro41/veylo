import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import { BlockColorSection, ColorPickerSubList } from "@/ui/editor/mobile-block-colors.client";

vi.mock("@/ui/editor/mobile-block-menu-sections.client", () => ({
  ActionItem: ({
    label,
    selected,
    onClick,
  }: {
    label: string;
    selected: boolean;
    onClick: () => void;
  }) => (
    <button type="button" data-selected={String(selected)} onClick={onClick}>
      {label}
    </button>
  ),
  SectionToggleItem: ({
    label,
    expanded,
    onToggle,
  }: {
    label: string;
    expanded: boolean;
    onToggle: () => void;
  }) => (
    <button type="button" aria-expanded={expanded} onClick={onToggle}>
      {label}
    </button>
  ),
}));

let container: HTMLDivElement;
let editorHost: HTMLDivElement;
let root: Root | undefined;
let editor: VeyloEditor | undefined;

beforeEach(() => {
  container = document.createElement("div");
  editorHost = document.createElement("div");
  document.body.append(container, editorHost);
  editor = BlockNoteEditor.create({ schema: editorSchema });
  editor.mount(editorHost);
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = undefined;
  editor?.unmount();
  editor = undefined;
  container.remove();
  editorHost.remove();
});

function requireEditor(): VeyloEditor {
  if (!editor) throw new Error("Editor not initialized");
  return editor;
}

function clickButtonMatching(substring: string) {
  const btn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent.includes(substring),
  );
  if (!btn) throw new Error(`Button not found: ${substring}`);
  btn.click();
}

it("applies inline text and background styles (add and remove default) when no blockId is given", () => {
  const ed = requireEditor();
  const focusSpy = vi.spyOn(ed, "focus");
  const addSpy = vi.spyOn(ed, "addStyles");
  const removeSpy = vi.spyOn(ed, "removeStyles");

  root = createRoot(container);
  flushSync(() => {
    root?.render(
      <ColorPickerSubList
        editor={ed}
        activeText="default"
        activeBg="default"
        preventFocusOnOpen={false}
      />,
    );
  });

  // Text color non-default -> addStyles; default -> removeStyles
  clickButtonMatching(`${ja.color_picker.text_title}: ${ja.color_picker.colors.red}`);
  expect(focusSpy).toHaveBeenCalled();
  expect(addSpy).toHaveBeenCalledWith({ textColor: "red" });

  clickButtonMatching(`${ja.color_picker.text_title}: ${ja.color_picker.colors.default}`);
  expect(removeSpy).toHaveBeenCalledWith({ textColor: "default" });

  // Background color non-default -> addStyles; default -> removeStyles
  clickButtonMatching(`${ja.color_picker.background_title}: ${ja.color_picker.colors.yellow}`);
  expect(addSpy).toHaveBeenCalledWith({ backgroundColor: "yellow" });

  clickButtonMatching(`${ja.color_picker.background_title}: ${ja.color_picker.colors.default}`);
  expect(removeSpy).toHaveBeenCalledWith({ backgroundColor: "default" });

  // Custom onPickColor callback overrides default handler
  const onPickColor = vi.fn();
  flushSync(() => {
    root?.render(
      <ColorPickerSubList
        editor={ed}
        activeText="red"
        activeBg="yellow"
        preventFocusOnOpen={true}
        onPickColor={onPickColor}
      />,
    );
  });
  clickButtonMatching(`${ja.color_picker.text_title}: ${ja.color_picker.colors.blue}`);
  expect(onPickColor).toHaveBeenCalledWith("text", "blue");
});

it("renders BlockColorSection toggle and updates block color when expanded", () => {
  const ed = requireEditor();
  const block = ed.document[0];
  const onToggle = vi.fn();

  root = createRoot(container);
  flushSync(() => {
    root?.render(
      <BlockColorSection
        editor={ed}
        block={block}
        expanded={false}
        preventFocusOnOpen={false}
        onToggle={onToggle}
      />,
    );
  });
  expect(container.querySelectorAll("button")).toHaveLength(1);
  container.querySelector("button")?.click();
  expect(onToggle).toHaveBeenCalledTimes(1);

  flushSync(() => {
    root?.render(
      <BlockColorSection
        editor={ed}
        block={block}
        expanded={true}
        preventFocusOnOpen={false}
        onToggle={onToggle}
      />,
    );
  });
  clickButtonMatching(`${ja.color_picker.text_title}: ${ja.color_picker.colors.green}`);
  expect(ed.document[0].props).toMatchObject({ textColor: "green" });
});
