import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { Item } from "@veylo/core";

const { duplicatePageMock, removeMock, vaultState, revisionPanelLoadMock } = vi.hoisted(() => ({
  duplicatePageMock: vi.fn(),
  removeMock: vi.fn(),
  revisionPanelLoadMock: vi.fn(),
  vaultState: {
    phase: "open",
    items: [] as Item[],
    selected: null as string | null,
    uncachedPages: new Set<string>(),
    workspaceId: "ws-1",
    accountId: "acc-1",
    readOnly: false,
  },
}));

vi.mock("@/application/vault.client", () => ({
  duplicatePage: duplicatePageMock,
  remove: removeMock,
  isWorkspaceReadOnly: () => vaultState.readOnly,
  useVault: (selector: (state: typeof vaultState) => unknown) => selector(vaultState),
}));

vi.mock("@/ui/vault-dialog.client", () => ({
  Modal: ({ title, children }: { title: string; children: ReactNode }) => (
    <dialog open aria-label={title}>
      <h2>{title}</h2>
      {children}
    </dialog>
  ),
}));

vi.mock("@/ui/shortcut-list.client", () => ({
  ShortcutList: () => <div data-testid="shortcut-list" />,
}));
vi.mock("@/ui/pages/offline-dialog.client", () => ({
  OfflineDialog: () => <div data-testid="offline-dialog" />,
}));
vi.mock("@/ui/pages/tag-dialog.client", () => ({
  TagDialog: () => <div data-testid="tag-dialog" />,
}));
vi.mock("@/ui/pages/trash-dialog.client", () => ({
  TrashDialog: () => <div data-testid="trash-dialog" />,
}));
vi.mock("@/ui/pages/vault-quick-open-dialog.client", () => ({
  VaultQuickOpenDialog: () => <div data-testid="quick-open-dialog" />,
}));
vi.mock("@/ui/editor/markdown-action.client", () => ({
  MarkdownDialog: ({ pageId }: { pageId: string }) => (
    <div data-testid="markdown-dialog">{pageId}</div>
  ),
}));
vi.mock("@/ui/settings/share-list-dialog.client", () => ({
  ShareListDialog: () => <div data-testid="share-list-dialog" />,
}));
vi.mock("@/ui/editor/share-dialog.client", () => ({
  selectShareVaultId: () => vaultState.workspaceId,
  ShareDialog: ({ pageId }: { pageId: string }) => <div data-testid="share-dialog">{pageId}</div>,
}));
vi.mock("@/ui/settings/notion-import.client", () => ({
  default: () => <div data-testid="notion-import" />,
}));
vi.mock("@/ui/settings/restore.client", () => ({
  default: () => <div data-testid="restore-dialog" />,
}));
vi.mock("@/ui/settings/rotation-settings.client", () => ({
  RevocationRotationPanel: () => <div data-testid="rotation-panel" />,
}));
vi.mock("@/ui/settings/settings.client", () => ({
  default: ({ initialSection }: { initialSection: string }) => (
    <div data-testid="settings-panel">{initialSection}</div>
  ),
}));
vi.mock("@/ui/revision-panel.client", () => ({
  default: ({ panel }: { panel: string }) => {
    revisionPanelLoadMock(panel);
    return <div data-testid={`revision-${panel}`} />;
  },
}));

import Panels from "@/ui/panels.client";

let container: HTMLDivElement;
let root: Root | undefined;

const closeMock = vi.fn();
const openMock = vi.fn();

const sampleItem: Item = {
  id: "page-1",
  title: "議事録",
  parentId: null,
  sortOrder: 0,
  updatedAt: 1000,
  tags: [],
  icon: null,
  blocks: [],
};

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  vi.clearAllMocks();
  vaultState.phase = "open";
  vaultState.items = [sampleItem];
  vaultState.selected = "page-1";
  vaultState.uncachedPages = new Set();
  vaultState.workspaceId = "ws-1";
  vaultState.readOnly = false;
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = undefined;
  container.remove();
});

function findButton(label: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll("button")].find((b) => b.textContent.includes(label));
  if (!btn) throw new Error(`Button not found: ${label}`);
  return btn;
}

it("routes every panel kind including shortcuts, dialogs, markdown, share, import, restore, rotation, and settings", async () => {
  root = createRoot(container);

  const simplePanels = [
    { panel: "shortcuts", testId: "shortcut-list" },
    { panel: "offline", testId: "offline-dialog" },
    { panel: "tags", testId: "tag-dialog" },
    { panel: "trash", testId: "trash-dialog" },
    { panel: "quick-open", testId: "quick-open-dialog" },
    { panel: "export-markdown", testId: "markdown-dialog" },
    { panel: "shares", testId: "share-list-dialog" },
    { panel: "share", testId: "share-dialog" },
    { panel: "restore", testId: "restore-dialog" },
    { panel: "rotation", testId: "rotation-panel" },
    { panel: "settings", testId: "settings-panel" },
    { panel: "devices", testId: "settings-panel" },
  ] as const;

  for (const { panel, testId } of simplePanels) {
    flushSync(() => root?.render(<Panels panel={panel} close={closeMock} open={openMock} />));
    expect(container.querySelector(`[data-testid="${testId}"]`)).not.toBeNull();
  }

  // Import panel uses lazy NotionImportForm
  flushSync(() => root?.render(<Panels panel="import" close={closeMock} open={openMock} />));
  await expect.poll(() => container.querySelector('[data-testid="notion-import"]')).not.toBeNull();

  // History and conflicts panels load RevisionPanel dynamically
  flushSync(() => root?.render(<Panels panel="history" close={closeMock} open={openMock} />));
  await expect
    .poll(() => container.querySelector('[data-testid="revision-history"]'))
    .not.toBeNull();

  flushSync(() => root?.render(<Panels panel="conflicts" close={closeMock} open={openMock} />));
  await expect
    .poll(() => container.querySelector('[data-testid="revision-conflicts"]'))
    .not.toBeNull();

  // Markdown & Share panels return null when locked
  vaultState.phase = "locked";
  flushSync(() =>
    root?.render(<Panels panel="export-markdown" close={closeMock} open={openMock} />),
  );
  expect(container.innerHTML).toBe("");

  flushSync(() => root?.render(<Panels panel="share" close={closeMock} open={openMock} />));
  expect(container.innerHTML).toBe("");

  flushSync(() => root?.render(<Panels panel="history" close={closeMock} open={openMock} />));
  expect(container.innerHTML).toBe("");
});

it("handles DuplicateDialog sibling/child toggle and DeleteDialog confirmation", async () => {
  duplicatePageMock.mockResolvedValue(undefined);
  removeMock.mockResolvedValue(undefined);

  root = createRoot(container);
  flushSync(() => root?.render(<Panels panel="duplicate" close={closeMock} open={openMock} />));

  const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
  expect(checkbox?.checked).toBe(false);
  checkbox?.click();
  expect(checkbox?.checked).toBe(true);

  findButton("複製する").click();
  await expect.poll(() => duplicatePageMock).toHaveBeenCalledWith("page-1", "child");
  expect(closeMock).toHaveBeenCalledTimes(1);

  // DeleteDialog removes selected or targetPageId item
  flushSync(() =>
    root?.render(<Panels panel="delete" close={closeMock} open={openMock} targetPageId="page-1" />),
  );
  expect(container.textContent).toContain("「議事録」を");
  findButton("ゴミ箱へ移動").click();
  await expect.poll(() => removeMock).toHaveBeenCalledWith(sampleItem);
  expect(closeMock).toHaveBeenCalledTimes(2);
});
