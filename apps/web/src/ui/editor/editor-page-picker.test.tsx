import { BlockNoteEditor } from "@blocknote/core";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import type { EditorInsertMenuState, VeyloEditor } from "@/ui/editor/editor-commands.client";

type MockPage = {
  id: string;
  title: string;
  parentId: string | null;
  sortOrder: number;
  updatedAt: number;
  tags: string[];
  icon: null;
};

type MockVault = {
  phase: "open" | "locked";
  accountId: string;
  workspaceId: string;
  items: MockPage[];
  selected: string | null;
};

const { closeMenuMock, commitMentionMock, subscribers, vaultState } = vi.hoisted(() => ({
  closeMenuMock: vi.fn(),
  commitMentionMock: vi.fn(),
  subscribers: new Set<(state: MockVault) => void>(),
  vaultState: {
    phase: "open",
    accountId: "acc-1",
    workspaceId: "ws-1",
    items: [],
    selected: "p-1",
  } as MockVault,
}));

vi.mock("@/application/vault.client", () => {
  const useVault = Object.assign(
    (selector: (state: MockVault) => unknown) => selector(vaultState),
    {
      getState: () => vaultState,
      subscribe: (fn: (state: MockVault) => void) => {
        subscribers.add(fn);
        return () => {
          subscribers.delete(fn);
        };
      },
    },
  );
  return { useVault };
});

vi.mock("@/ui/editor/editor-commands.client", () => ({
  closeEditorInsertMenu: closeMenuMock,
  commitEditorPageMentionInsert: commitMentionMock,
}));

vi.mock("@/ui/editor/editor-insert-combobox.client", () => ({
  useInsertComboboxFocusAndKeys: () => ({
    inputRef: { current: null },
    composing: false,
    startComposition: vi.fn(),
    endComposition: vi.fn(),
    onKeyDown: vi.fn(),
  }),
  useOptionClick: (id: string, onPick: (targetId: string) => void) => () => onPick(id),
}));

import { EditorPagePickerView } from "@/ui/editor/editor-page-picker.client";

let container: HTMLDivElement;
let root: Root | undefined;
let editor: VeyloEditor;

function makePage(id: string, title: string): MockPage {
  return {
    id,
    title,
    parentId: null,
    sortOrder: 0,
    updatedAt: 1000,
    tags: [],
    icon: null,
  };
}

const replaceState: Extract<EditorInsertMenuState, { kind: "page" }> = {
  kind: "page",
  targetBlockId: "blk-1",
  mode: "after",
};

const insertState: Extract<EditorInsertMenuState, { kind: "page" }> = {
  kind: "page",
  targetBlockId: "blk-1",
  mode: "inline",
};

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  editor = BlockNoteEditor.create({ schema: editorSchema });
  vi.clearAllMocks();
  subscribers.clear();
  vaultState.phase = "open";
  vaultState.accountId = "acc-1";
  vaultState.workspaceId = "ws-1";
  vaultState.items = [makePage("p-1", "Current"), makePage("p-2", "Roadmap")];
  vaultState.selected = "p-1";
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = undefined;
  container.remove();
});

function setSearchInput(value: string) {
  const input = container.querySelector<HTMLInputElement>("input");
  if (!input) throw new Error("Search input not found");
  Reflect.set(HTMLInputElement.prototype, "value", value, input);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("filters candidates, commits selected page mention, and closes menu on vault switch", () => {
  root = createRoot(container);
  flushSync(() => {
    root?.render(<EditorPagePickerView editor={editor} state={replaceState} />);
  });

  // Candidate Roadmap renders and clicking commits mention + closes menu
  const option = container.querySelector<HTMLElement>('[data-page-id="p-2"]');
  expect(option).not.toBeNull();
  option?.click();
  expect(commitMentionMock).toHaveBeenCalledWith(editor, vaultState.items[1], "blk-1", "after");
  expect(closeMenuMock).toHaveBeenCalledWith(editor);

  // Non-matching query shows empty search message
  flushSync(() => {
    setSearchInput("zzzz-no-match");
  });
  expect(container.querySelector("output")?.textContent).toBe("一致するページがありません");

  // Workspace change dismisses picker
  closeMenuMock.mockClear();
  for (const fn of subscribers) {
    fn({ ...vaultState, workspaceId: "ws-2" });
  }
  expect(closeMenuMock).toHaveBeenCalledWith(editor);
});

it("shows no-pages message when vault has no items and footer when matches exceed limit", () => {
  vaultState.items = [];
  vaultState.selected = null;
  root = createRoot(container);
  flushSync(() => {
    root?.render(<EditorPagePickerView editor={editor} state={insertState} />);
  });
  expect(container.querySelector("output")?.textContent).toBe("ページがありません");

  // Many pages trigger footer
  vaultState.items = Array.from({ length: 120 }, (_, i) => makePage(`p-${i}`, `Page ${i}`));
  flushSync(() => {
    root?.render(<EditorPagePickerView editor={editor} state={insertState} />);
  });
  expect(container.querySelector(".bn-mention-menu-footer")?.textContent).toContain("全 120 件");
});
