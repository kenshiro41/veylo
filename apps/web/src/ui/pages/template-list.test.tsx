import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { Item } from "@veylo/core";
import { requireValue } from "@veylo/shared";
import { TemplateList } from "./template-list.client";

const fixture = vi.hoisted(() => ({
  items: [] as Item[],
  createFromTemplate: vi.fn<(id: string) => Promise<void>>(),
}));

vi.mock("@/application/vault.client", () => ({
  createFromTemplate: fixture.createFromTemplate,
}));

vi.mock("@/ui/hooks/use-vault-selector", () => ({
  sameTreeItems: () => false,
  useVaultSelector: (select: (state: { items: Item[] }) => unknown) =>
    select({ items: fixture.items }),
}));

function makeTemplate(id: string, title: string, locked = false): Item {
  return {
    id,
    kind: "notes",
    title,
    icon: "",
    tags: [],
    parentId: null,
    favorite: false,
    template: true,
    locked,
    order: 0,
    blocks: [],
  };
}

afterEach(() => {
  fixture.items = [];
  fixture.createFromTemplate.mockReset();
});

it("renders nothing when no templates exist", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(<TemplateList choose={vi.fn()} panel={vi.fn()} readOnly={false} />),
    );
    expect(host.innerHTML).toBe("");
  } finally {
    root.unmount();
    host.remove();
  }
});

it("expands templates and supports editing, creating from template, and deleting unlocked templates", async () => {
  const unlocked = makeTemplate("t1", "議事録", false);
  const locked = makeTemplate("t2", "固定ひな型", true);
  fixture.items = [unlocked, locked];
  fixture.createFromTemplate.mockResolvedValue();
  const choose = vi.fn();
  const panel = vi.fn();

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<TemplateList choose={choose} panel={panel} readOnly={false} />));
    const toggle = requireValue(host.querySelector<HTMLButtonElement>("button[aria-expanded]"));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    flushSync(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const editBtn = requireValue(
      host.querySelector<HTMLButtonElement>('button[aria-label="議事録を編集"]'),
    );
    flushSync(() => editBtn.click());
    expect(choose).toHaveBeenCalledWith(unlocked);

    const lockedOpenBtn = requireValue(
      host.querySelector<HTMLButtonElement>('button[aria-label="固定ひな型を開く"]'),
    );
    flushSync(() => lockedOpenBtn.click());
    expect(choose).toHaveBeenCalledWith(locked);

    const createBtn = requireValue(
      host.querySelector<HTMLButtonElement>('button[aria-label="議事録からページを作成"]'),
    );
    flushSync(() => createBtn.click());
    await vi.waitFor(() => {
      expect(fixture.createFromTemplate).toHaveBeenCalledExactlyOnceWith("t1");
    });

    const deleteBtn = requireValue(
      host.querySelector<HTMLButtonElement>('button[aria-label="議事録を削除"]'),
    );
    flushSync(() => deleteBtn.click());
    expect(panel).toHaveBeenCalledWith("delete", deleteBtn);
    expect(host.querySelector('button[aria-label="固定ひな型を削除"]')).toBeNull();
  } finally {
    root.unmount();
    host.remove();
  }
});

it("hides create and delete actions when workspace is read-only", () => {
  fixture.items = [makeTemplate("t1", "議事録", false)];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<TemplateList choose={vi.fn()} panel={vi.fn()} readOnly />));
    const toggle = requireValue(host.querySelector<HTMLButtonElement>("button[aria-expanded]"));
    flushSync(() => toggle.click());
    expect(host.querySelector('button[aria-label="議事録を開く"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="議事録からページを作成"]')).toBeNull();
    expect(host.querySelector('button[aria-label="議事録を削除"]')).toBeNull();
  } finally {
    root.unmount();
    host.remove();
  }
});
