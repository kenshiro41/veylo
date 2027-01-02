import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { OfflineDialog } from "./offline-dialog.client";

type MockVaultState = {
  items: Array<{ id: string; title: string }>;
  selected: string | undefined;
  session: { approved: boolean } | null;
  pending: number;
  unsaved: boolean;
  uncachedPages: number;
  syncStatus: string;
  workspaces: unknown[];
  pendingKeys: number;
  bundle: unknown;
};

const defaultState = (): MockVaultState => ({
  items: [],
  selected: undefined,
  session: { approved: true },
  pending: 0,
  unsaved: false,
  uncachedPages: 0,
  syncStatus: "idle",
  workspaces: [],
  pendingKeys: 0,
  bundle: null,
});

const fixture = vi.hoisted(() => {
  const listeners = new Set<(state: MockVaultState) => void>();
  const holder = {
    state: {
      items: [] as Array<{ id: string; title: string }>,
      selected: undefined as string | undefined,
      session: { approved: true } as { approved: boolean } | null,
      pending: 0,
      unsaved: false,
      uncachedPages: 0,
      syncStatus: "idle",
      workspaces: [] as unknown[],
      pendingKeys: 0,
      bundle: null as unknown,
    },
  };
  return {
    holder,
    listeners,
    setState: (patch: Partial<MockVaultState>) => {
      holder.state = { ...holder.state, ...patch };
      for (const listener of listeners) listener(holder.state);
    },
    checkOfflinePage:
      vi.fn<
        (id: string, signal?: AbortSignal) => Promise<"missing" | "partial" | "stale" | "ready">
      >(),
    fetchOfflinePage:
      vi.fn<
        (id: string, signal?: AbortSignal) => Promise<"missing" | "partial" | "stale" | "ready">
      >(),
    listOfflineCache:
      vi.fn<
        (signal?: AbortSignal) => Promise<Array<{ id: string; bytes: number; reason?: string }>>
      >(),
    releaseOfflineCache: vi.fn<(ids: string[], signal?: AbortSignal) => Promise<void>>(),
  };
});

vi.mock("@/application/vault.client", () => ({
  useVault: Object.assign(
    (select: (state: MockVaultState) => unknown) => select(fixture.holder.state),
    {
      getState: () => fixture.holder.state,
      subscribe: (listener: (state: MockVaultState) => void) => {
        fixture.listeners.add(listener);
        return () => fixture.listeners.delete(listener);
      },
    },
  ),
  checkOfflinePage: fixture.checkOfflinePage,
  fetchOfflinePage: fixture.fetchOfflinePage,
  listOfflineCache: fixture.listOfflineCache,
  releaseOfflineCache: fixture.releaseOfflineCache,
}));

function findButton(root: ParentNode, label: string) {
  return requireValue(
    [...root.querySelectorAll("button")].find((b) => b.textContent.includes(label)),
  );
}

afterEach(() => {
  fixture.holder.state = defaultState();
  fixture.listeners.clear();
  fixture.checkOfflinePage.mockReset();
  fixture.fetchOfflinePage.mockReset();
  fixture.listOfflineCache.mockReset();
  fixture.releaseOfflineCache.mockReset();
});

it("shows an empty message when no pages exist", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OfflineDialog close={vi.fn()} />));
    expect(host.textContent).toContain("対象のページがありません");
  } finally {
    root.unmount();
    host.remove();
  }
});

it("fetches, cancels, handles errors, and releases single and bulk offline cache entries", async () => {
  fixture.holder.state = {
    ...defaultState(),
    items: [
      { id: "p1", title: "設計メモ" },
      { id: "p2", title: "" },
      { id: "p3", title: "大型資料" },
    ],
    selected: "p1",
  };
  fixture.checkOfflinePage.mockResolvedValue("missing");
  fixture.listOfflineCache.mockResolvedValue([
    { id: "p1", bytes: 512 },
    { id: "p2", bytes: 2048, reason: "未同期" },
    { id: "p3", bytes: 2 * 1024 * 1024 },
  ]);
  fixture.releaseOfflineCache.mockResolvedValue();

  const pendingFetch = Promise.withResolvers<"ready">();
  fixture.fetchOfflinePage
    .mockReturnValueOnce(pendingFetch.promise)
    .mockRejectedValueOnce(new Error("quota"))
    .mockResolvedValueOnce("ready");

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OfflineDialog close={vi.fn()} />));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("本文が未取得です");
      expect(host.textContent).toContain("約 512 B");
      expect(host.textContent).toContain("約 2.0 KiB · 未同期");
      expect(host.textContent).toContain("約 2.0 MiB");
    });

    // Cancel an in-flight fetch
    flushSync(() => findButton(host, "本文と添付を取得").click());
    expect(host.textContent).toContain("取得中…");
    flushSync(() => findButton(host, "取得を中止").click());
    expect(host.textContent).toContain("取得を中止しました");

    // Failed fetch shows error message
    flushSync(() => findButton(host, "本文と添付を取得").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("取得できませんでした");
    });

    // Successful fetch updates status
    flushSync(() => findButton(host, "本文と添付を取得").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("この端末で利用できます");
    });

    // Release one eligible entry
    const releaseOneButton = requireValue(
      host.querySelector<HTMLButtonElement>('button[aria-label="設計メモのキャッシュを解放"]'),
    );
    flushSync(() => releaseOneButton.click());
    await vi.waitFor(() => {
      expect(fixture.releaseOfflineCache).toHaveBeenCalledWith(["p1"], expect.any(AbortSignal));
      expect(findButton(host, "同期済みを一括解放").disabled).toBe(false);
    });

    // Release all eligible entries (excluding p2 which has a reason)
    flushSync(() => findButton(host, "同期済みを一括解放").click());
    await vi.waitFor(() => {
      expect(fixture.releaseOfflineCache).toHaveBeenCalledWith(
        ["p1", "p3"],
        expect.any(AbortSignal),
      );
    });
  } finally {
    pendingFetch.resolve("ready");
    root.unmount();
    host.remove();
  }
});

it("reports check and cache-listing failures and reloads when vault state changes", async () => {
  fixture.holder.state = {
    ...defaultState(),
    items: [{ id: "p1", title: "テスト" }],
    selected: "p1",
  };
  fixture.checkOfflinePage
    .mockRejectedValueOnce(new Error("check failed"))
    .mockResolvedValueOnce("stale");
  fixture.listOfflineCache
    .mockRejectedValueOnce(new Error("list failed"))
    .mockResolvedValueOnce([]);

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OfflineDialog close={vi.fn()} />));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("保存内容を確認できません");
      expect(host.textContent).toContain("キャッシュを確認できません");
    });

    fixture.setState({ pending: 1 });
    await vi.waitFor(() => {
      expect(host.textContent).toContain("最新化が必要です");
      expect(host.textContent).toContain("キャッシュ済みのページはありません");
    });
  } finally {
    root.unmount();
    host.remove();
  }
});
