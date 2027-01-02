import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { TagDialog } from "./tag-dialog.client";

const fixture = vi.hoisted(() => ({
  state: {
    items: [] as Array<{ id: string; title: string; tags: string[] }>,
    readOnly: false,
  },
  updateTag:
    vi.fn<(source: string, next: string | null) => Promise<{ updated: number; skipped: number }>>(),
}));

vi.mock("@/application/vault.client", () => ({
  useVault: Object.assign(
    (select: (state: typeof fixture.state) => unknown) => select(fixture.state),
    { getState: () => fixture.state },
  ),
  isWorkspaceReadOnly: (state: typeof fixture.state) => state.readOnly,
  updateTag: fixture.updateTag,
}));

function setInputValue(input: HTMLInputElement, value: string) {
  Reflect.set(HTMLInputElement.prototype, "value", value, input);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButton(root: ParentNode, label: string) {
  return requireValue(
    [...root.querySelectorAll("button")].find((b) => b.textContent.includes(label)),
  );
}

afterEach(() => {
  fixture.state.items = [];
  fixture.state.readOnly = false;
  fixture.updateTag.mockReset();
});

it("shows an empty notice when no tags exist", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<TagDialog close={vi.fn()} />));
    expect(host.textContent).toContain("タグはありません");
  } finally {
    root.unmount();
    host.remove();
  }
});

it("renames, merges, and deletes tags and reports updated and skipped counts", async () => {
  fixture.state.items = [
    { id: "p1", title: "A", tags: ["beta", "alpha", "alpha"] },
    { id: "p2", title: "B", tags: ["alpha"] },
  ];
  fixture.updateTag
    .mockResolvedValueOnce({ updated: 2, skipped: 1 })
    .mockResolvedValueOnce({ updated: 1, skipped: 0 });

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<TagDialog close={vi.fn()} />));
    const rows = [...host.querySelectorAll("button")].filter((b) => b.textContent.startsWith("#"));
    expect(rows.map((r) => r.textContent)).toStrictEqual(["#alpha2ページ", "#beta1ページ"]);

    flushSync(() => rows[0].click());
    expect(host.textContent).toContain("#alpha（2ページ）");

    const input = requireValue(host.querySelector("input"));
    // Typing an existing tag switches the button label to 統合
    flushSync(() => setInputValue(input, "beta"));
    const mergeButton = findButton(host, "統合");
    expect(mergeButton.disabled).toBe(false);
    flushSync(() => mergeButton.click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain(
        "2ページを更新しました。ロック中または閲覧のみの1ページをスキップしました。",
      );
    });
    expect(fixture.updateTag).toHaveBeenNthCalledWith(1, "alpha", "beta");

    // Delete flow requires two clicks (削除 -> 削除を確定)
    flushSync(() => findButton(host, "#beta").click());
    flushSync(() => findButton(host, "削除").click());
    expect(host.textContent).toContain("対象ページからこのタグを削除します");
    flushSync(() => findButton(host, "削除を確定").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("1ページを更新しました。");
    });
    expect(fixture.updateTag).toHaveBeenNthCalledWith(2, "beta", null);
  } finally {
    root.unmount();
    host.remove();
  }
});

it("disables editing and shows a read-only notice in read-only workspaces", () => {
  fixture.state.items = [{ id: "p1", title: "A", tags: ["work"] }];
  fixture.state.readOnly = true;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<TagDialog close={vi.fn()} />));
    flushSync(() => findButton(host, "#work").click());
    expect(host.textContent).toContain("閲覧のみのため、1ページをスキップします。");
    expect(host.querySelector("input")).toBeNull();
    flushSync(() => findButton(host, "戻る").click());
    expect(host.textContent).toContain("#work");
  } finally {
    root.unmount();
    host.remove();
  }
});
