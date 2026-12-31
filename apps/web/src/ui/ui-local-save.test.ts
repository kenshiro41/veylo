import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import * as Y from "yjs";
import {
  editPage,
  loadPage,
  mergePage,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import {
  history,
  lockVault,
  openVault,
  pageDocument,
  restoreRevision,
  save,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { currentDb, registerFixtureHooks, initial, workspace } from "@/ui/ui.fixture";
import { decryptItem, encryptAttachment, encryptItem } from "@veylo/crypto";
import { syncEvent } from "../../../../tests/fixtures/encrypted";
import { requireValue } from "../../../../tests/fixtures/required";
registerFixtureHooks();
it.for([
  {
    failure: "quota",
    expectedAlert: "保存領域が不足",
    createInterrupt: () =>
      function (
        this: { onsuccess?: (key: string) => void },
        _key: unknown,
        _row: unknown,
        _tx: { abort(): void },
      ) {
        throw new DOMException("disk full", "QuotaExceededError");
      },
  },
  {
    failure: "abort",
    expectedAlert: "保存処理が中断",
    createInterrupt: () =>
      function (
        this: { onsuccess?: (key: string) => void },
        _key: unknown,
        _row: unknown,
        tx: { abort(): void },
      ) {
        this.onsuccess = () => tx.abort();
      },
  },
])(
  "retains the last encrypted save and retries after a late $failure failure",
  async ({ expectedAlert, createInterrupt }) => {
    const { a } = await workspace();
    const db = currentDb();
    const previous = await db.items.get(a.id);
    const queue = await db.queue.toArray();
    const interrupt = createInterrupt();
    db.queue.hook("creating", interrupt);
    try {
      await page.getByLabelText("ページタイトル").fill("Retry title");
      await expect
        .element(page.getByRole("button", { name: "この端末への保存に失敗" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("alert").filter({ hasText: expectedAlert }))
        .toBeVisible();
      expect(await db.items.get(a.id)).toStrictEqual(previous);
      expect(await db.queue.toArray()).toStrictEqual(queue);
    } finally {
      db.queue.hook("creating").unsubscribe(interrupt);
    }
    await page.getByRole("button", { name: "この端末への保存に失敗" }).click();
    await page.getByRole("button", { name: "保存を再試行", exact: true }).click();
    await expect.poll(() => useVault.getState().unsaved).toBe(0);
    await lockVault();
    await openVault(initial.recoveryKey);
    expect(useVault.getState().items.find((item) => item.id === a.id)?.title).toBe("Retry title");
  },
);
it("tracks and retries unsaved editor text when IndexedDB rejects its snapshot", async () => {
  const { a } = await workspace();
  await expect.poll(() => document.querySelector(".bn-editor")).not.toBeNull();
  const saveSpy = vi.spyOn(currentDb(), "save").mockRejectedValue(new Error("disk full"));
  await userEvent.click(requireValue(document.querySelector<HTMLElement>(".bn-editor")));
  await userEvent.keyboard("body awaiting local storage");
  expect(useVault.getState().unsaved).toBeGreaterThan(0);
  await page.getByRole("button", { name: "この端末への保存に失敗" }).click();
  const retry = page.getByRole("button", { name: "保存を再試行", exact: true });
  await expect.element(retry).toBeVisible();
  // Keep pending autosaves failing until the user actually clicks retry.
  retry.element().addEventListener("click", () => saveSpy.mockRestore(), { once: true });
  await retry.click();
  await expect.poll(() => useVault.getState().unsaved).toBe(0);
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(
    JSON.stringify(useVault.getState().items.find((item) => item.id === a.id)?.blocks),
  ).toContain("body awaiting local storage");
});
it("keeps typing that overtakes a queued editor save through lock and reopen", async () => {
  const { a } = await workspace();
  await expect.poll(() => document.querySelector(".bn-editor")).not.toBeNull();
  const gate = Promise.withResolvers<void>();
  const persist = currentDb().save.bind(currentDb());
  const saving = vi
    .spyOn(currentDb(), "save")
    .mockImplementationOnce(async (value, expectedRevision) => {
      await gate.promise;
      await persist(value, expectedRevision);
    });
  const title = updatePage(a.id, { title: "New title" });
  try {
    await expect.poll(() => saving.mock.calls.length).toBe(1);
    await userEvent.click(requireValue(document.querySelector<HTMLElement>(".bn-editor")));
    await userEvent.keyboard("first");
    window.dispatchEvent(new Event("veylo:flush"));
    await userEvent.keyboard("-second");
    gate.resolve();
    await title;
    await expect.poll(() => saving.mock.calls.length).toBeGreaterThan(1);
    const firstEditorWrite = requireValue(saving.mock.calls[1]?.[0]);
    const persisted = await decryptItem(
      requireValue(initial.keys.get(firstEditorWrite.vaultId)),
      firstEditorWrite,
    );
    expect(JSON.stringify(persisted)).toContain("first-second");
    await expect.element(page.getByLabelText("ページ本文")).toHaveTextContent("first-second");
    await lockVault();
    await openVault(initial.recoveryKey);
    const saved = requireValue(useVault.getState().items.find((item) => item.id === a.id));
    expect(saved.title).toBe("New title");
    expect(JSON.stringify(saved.blocks).match(/first-second/g)).toHaveLength(1);
  } finally {
    gate.resolve();
  }
});

it("refreshes a queued direct snapshot after a deletion during the preceding commit", async () => {
  const { a } = await workspace();
  const body = page.getByLabelText("ページ本文");
  await expect.element(body).toBeVisible();
  const store = currentDb();
  const persist = store.save.bind(store);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const saving = vi.spyOn(store, "save").mockImplementationOnce(async (item, revision) => {
    started.resolve();
    await release.promise;
    await persist(item, revision);
  });
  try {
    await body.click();
    await userEvent.keyboard("x");
    await started.promise;
    await userEvent.keyboard("y");
    window.dispatchEvent(new Event("veylo:flush"));
    // The queued capture contains "xy". A deletion alone must invalidate it
    // before the next write starts, even though the Yjs state vector is unchanged.
    await userEvent.keyboard("{Backspace}{Backspace}");
    window.dispatchEvent(new Event("veylo:flush"));
    release.resolve();
    await expect.poll(() => useVault.getState().unsaved).toBe(0);
    const queued = requireValue(saving.mock.calls[1]?.[0]);
    const persisted = await decryptItem(requireValue(initial.keys.get(queued.vaultId)), queued);
    expect(JSON.stringify(persisted)).not.toContain('"text":"xy"');
    await expect.element(body).not.toHaveTextContent("x");
    await lockVault();
    await openVault(initial.recoveryKey);
    const saved = requireValue(useVault.getState().items.find((item) => item.id === a.id));
    expect(JSON.stringify(saved.blocks)).not.toContain('"text":"x"');
  } finally {
    release.resolve();
  }
});

it("recovers a failed editor write after switching to another page", async () => {
  const { a, b } = await workspace();
  await expect.poll(() => document.querySelector(".bn-editor")).not.toBeNull();
  const pending = Promise.withResolvers<void>();
  const saveSpy = vi.spyOn(currentDb(), "save").mockReturnValueOnce(pending.promise);
  try {
    await userEvent.click(requireValue(document.querySelector<HTMLElement>(".bn-editor")));
    await userEvent.keyboard("A");
    window.dispatchEvent(new Event("veylo:flush"));
    await expect.poll(() => saveSpy.mock.calls.length).toBe(1);
    await page
      .getByRole("navigation", { name: "ページ一覧" })
      .getByRole("button", { name: /Beta/ })
      .click();
    await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Beta");
    pending.reject(new Error("disk full"));
    await expect.poll(() => useVault.getState().saveFailed).toBe(true);
    window.dispatchEvent(new Event("veylo:flush"));
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(useVault.getState().unsaved).toBe(1);

    await page.getByRole("button", { name: "この端末への保存に失敗" }).click();
    await page.getByRole("button", { name: "保存を再試行", exact: true }).click();
    await expect.poll(() => useVault.getState().unsaved).toBe(0);
    expect(saveSpy).toHaveBeenCalledTimes(2);
    await lockVault();
    await openVault(initial.recoveryKey);
    const items = useVault.getState().items;
    expect(JSON.stringify(items.find((item) => item.id === a.id)?.blocks)).toContain('"text":"A"');
    expect(items.find((item) => item.id === b.id)?.blocks).toStrictEqual(b.blocks);
  } finally {
    pending.resolve();
  }
});
it("keeps the unsaved-change warning when a failed editor is unmounted by locking", async () => {
  await workspace();
  await expect.poll(() => document.querySelector(".bn-editor")).not.toBeNull();
  vi.spyOn(currentDb(), "save").mockRejectedValue(new Error("disk full"));
  await userEvent.click(requireValue(document.querySelector<HTMLElement>(".bn-editor")));
  await userEvent.keyboard("text that cannot be saved");
  await expect.element(page.getByRole("button", { name: "この端末への保存に失敗" })).toBeVisible();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect
    .element(page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("alert").filter({ hasText: "保存できていない変更" }))
    .toBeVisible();
  expect(document.querySelector(".bn-editor")).toBeNull();
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  await lockVault(false, false);
  expect(useVault.getState().error).toContain("保存できていない変更");
});
it("searches parent pages, cancels unmatched input and persists selection and removal", async () => {
  const { a, b } = await workspace();
  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /Beta/ })
    .click();
  const parent = page.getByRole("button", { name: /^親ページ / });
  const search = page.getByPlaceholder("親ページを検索", { exact: true });
  await expect.element(parent).toHaveTextContent("Alpha");
  await parent.click();
  await expect
    .element(page.getByRole("option", { name: "Beta", exact: true }))
    .not.toBeInTheDocument();
  await search.fill("no match");
  await expect.element(page.getByRole("option")).not.toBeInTheDocument();
  await expect.element(page.getByText("結果が見つかりません", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
  await parent.click();
  await expect.element(search).toHaveValue("");
  await search.fill("なし");
  await page.getByRole("option", { name: "親ページなし", exact: true }).click();
  await expect.element(parent).toHaveTextContent("親ページなし");
  await parent.click();
  await search.fill("LPH");
  await expect.element(page.getByRole("option", { name: "Alpha", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "親ページなし", exact: true }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(parent).toHaveTextContent("Alpha");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /Beta/ })
    .click();
  await parent.click();
  await search.fill("なし");
  await page.getByRole("option", { name: "親ページなし", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBeNull();
});
it("releases an attachment URL that finishes loading after its editor is closed", async () => {
  const { a } = await workspace();
  const vault = initial.bundle.vaults[0];
  const asset = await encryptAttachment(
    requireValue(initial.keys.get(vault.id)),
    vault.id,
    1,
    new Uint8Array([1]),
  );
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const requests = vi.fn().mockReturnValue(pending);
  vi.stubGlobal("fetch", requests);
  const created = vi.spyOn(URL, "createObjectURL");
  const revoked = vi.spyOn(URL, "revokeObjectURL");
  await save({ ...a, blocks: [{ type: "image", props: { url: `veylo-file:${asset.id}` } }] });
  await expect.poll(() => requests.mock.calls.length).toBe(1);
  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /Beta/ })
    .click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Beta");
  release(Response.json(asset));
  await expect.poll(() => created.mock.results.length).toBe(1);
  await expect.poll(() => revoked.mock.calls).toContainEqual([created.mock.results[0].value]);
});

it("flushes the mounted editor's pending Undo/Redo changes before restoring a revision", async () => {
  const { a } = await workspace();
  await expect.poll(() => document.querySelector(".bn-editor")).not.toBeNull();
  const live = pageDocument(a.id);
  await expect.poll(() => live.doc.getMap("page").get("richText")).toBe(true);
  await updatePage(a.id, { blocks: readPage(live).blocks });
  const selected = requireValue((await history(a.id)).items[0]).item;
  const origin = "test-editor-edit";
  const undo = new Y.UndoManager(live.doc.getXmlFragment("body"), {
    trackedOrigins: new Set([origin]),
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    live.doc.transact(
      () =>
        editPage(live, {
          ...selected,
          blocks: [{ id: "pending", type: "paragraph", content: "Pending editor body" }],
        }),
      origin,
    );
    undo.undo();
    undo.redo();
    expect(useVault.getState().unsaved).toBeGreaterThan(0);
    expect(useVault.getState().items.find((item) => item.id === a.id)).toStrictEqual(selected);
    expect(JSON.stringify(readPage(live).blocks)).toContain("Pending editor body");
    const restored = restoreRevision(selected);
    vi.advanceTimersByTime(450);
    vi.useRealTimers();
    await restored;
    expect(readPage(live)).toStrictEqual(selected);
    expect(
      (await history(a.id)).items.some((entry) =>
        JSON.stringify(entry.item.blocks).includes("Pending editor body"),
      ),
    ).toBe(true);
    await expect
      .poll(() => document.querySelector(".bn-editor")?.textContent)
      .not.toContain("Pending editor body");
    expect(useVault.getState().unsaved).toBe(0);
    await lockVault();
    await openVault(initial.recoveryKey);
    expect(useVault.getState().items.find((item) => item.id === a.id)).toStrictEqual(selected);
  } finally {
    vi.useRealTimers();
    undo.destroy();
  }
});

it("merges a peer body into the mounted editor without replaying a queued local snapshot", async () => {
  const { a } = await workspace();
  const live = pageDocument(a.id);
  await expect.poll(() => live.doc.getMap("page").get("richText")).toBe(true);
  await updatePage(a.id, { blocks: readPage(live).blocks });
  const store = currentDb();
  const base = requireValue(await store.items.get(a.id));
  const vaultId = base.item.vaultId;
  const key = requireValue(initial.keys.get(vaultId));
  await store.queue.where("item.id").equals(a.id).delete();
  await store.apply(syncEvent(base.item));
  const peer = loadPage(await decryptItem(key, base.item), base.item.revisionId);
  const remote = readPage(peer);
  editPage(peer, {
    ...remote,
    blocks: [...remote.blocks, { id: "peer-block", type: "paragraph", content: "Peer body" }],
  });
  const remoteItem = await encryptItem(key, vaultId, 1, a.id, snapshotPage(peer));

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalSave = store.save.bind(store);
  vi.spyOn(store, "save").mockImplementationOnce(async (encrypted, expectedRevision) => {
    started.resolve();
    await release.promise;
    await originalSave(encrypted, expectedRevision);
  });
  try {
    await userEvent.click(requireValue(document.querySelector<HTMLElement>(".bn-editor")));
    await userEvent.keyboard("First local");
    window.dispatchEvent(new Event("veylo:flush"));
    await started.promise;
    await userEvent.keyboard(" second local");
    window.dispatchEvent(new Event("veylo:flush"));
    await store.apply(syncEvent(remoteItem, 2));
    release.resolve();
    await expect.poll(() => useVault.getState().unsaved).toBe(0);
    await expect
      .poll(() => document.querySelector(".bn-editor")?.textContent)
      .toContain("Peer body");
    await expect
      .poll(() => document.querySelector(".bn-editor")?.textContent)
      .toContain("First local second local");
    const row = requireValue(await store.items.get(a.id));
    const local = loadPage(await decryptItem(key, row.item), row.item.revisionId);
    try {
      expect(mergePage(peer, local)).toBe(true);
      expect(JSON.stringify(readPage(peer).blocks)).toContain("First local second local");
      expect(JSON.stringify(readPage(peer).blocks)).toContain("Peer body");
    } finally {
      local.doc.destroy();
    }
  } finally {
    release.resolve();
    peer.doc.destroy();
  }
});

it("flushes offline editor edits to encrypted storage and outbox when opening an external link, preserving them across reload", async () => {
  const { a } = await workspace();
  await expect.poll(() => document.querySelector(".bn-editor")).not.toBeNull();
  const externalUrl = "https://example.org/offline-guide";
  await save({
    ...a,
    blocks: [
      {
        type: "paragraph",
        content: [
          {
            type: "link",
            href: externalUrl,
            content: [{ type: "text", text: "外部資料", styles: {} }],
          },
        ],
      },
    ],
  });
  await expect
    .poll(() => document.querySelector<HTMLAnchorElement>(`.bn-editor a[href="${externalUrl}"]`))
    .not.toBeNull();
  await expect.poll(() => useVault.getState().unsaved).toBe(0);

  const store = currentDb();
  await store.queue.where("item.id").equals(a.id).delete();
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    window.dispatchEvent(new Event("offline"));
    await userEvent.click(requireValue(document.querySelector<HTMLElement>(".bn-editor")));
    await userEvent.keyboard("オフライン追記");
    expect(useVault.getState().unsaved).toBeGreaterThan(0);

    const anchor = requireValue(
      document.querySelector<HTMLAnchorElement>(`.bn-editor a[href="${externalUrl}"]`),
    );
    await userEvent.click(anchor);

    expect(openSpy).toHaveBeenCalledExactlyOnceWith(externalUrl, "_blank", "noopener,noreferrer");
    await expect.poll(() => useVault.getState().unsaved).toBe(0);
    await expect
      .poll(() => store.queue.where("item.id").equals(a.id).count())
      .toBeGreaterThanOrEqual(1);

    await lockVault();
    await openVault(initial.recoveryKey);
    const reopened = requireValue(useVault.getState().items.find((item) => item.id === a.id));
    const serialized = JSON.stringify(reopened.blocks);
    expect(serialized).toContain("オフライン追記");
    expect(serialized).toContain(externalUrl);
    expect(await store.queue.where("item.id").equals(a.id).count()).toBeGreaterThanOrEqual(1);
  } finally {
    onlineSpy.mockRestore();
    openSpy.mockRestore();
  }
});

it("commits IME title edits once without saving intermediate pre-edit kana and flushes mid-IME on background", async () => {
  const { a } = await workspace();
  const titleInput = requireValue(
    document.querySelector<HTMLTextAreaElement>('textarea[aria-label="ページタイトル"]'),
  );
  const setInputValue = (value: string) => {
    Reflect.set(HTMLTextAreaElement.prototype, "value", value, titleInput);
  };
  const baselineCount = (await history(a.id)).items.length;

  titleInput.focus();
  titleInput.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  setInputValue("か");
  titleInput.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  setInputValue("かくてい");
  titleInput.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  expect((await history(a.id)).items).toHaveLength(baselineCount);
  expect(titleInput.value).toBe("かくてい");

  setInputValue("確定タイトル");
  titleInput.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  titleInput.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  await expect.poll(() => useVault.getState().unsaved).toBe(0);
  await expect
    .poll(async () => (await history(a.id)).items.map((entry) => entry.item.title))
    .toContain("確定タイトル");
  const titlesAfterCommit = (await history(a.id)).items.map((entry) => entry.item.title);
  expect(titlesAfterCommit).not.toContain("か");
  expect(titlesAfterCommit).not.toContain("かくてい");

  // Mid-IME backgrounding flushes the in-progress draft so mobile OS suspension does not drop it.
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    titleInput.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    setInputValue("退避中の下書き");
    titleInput.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    window.dispatchEvent(new Event("veylo:flush"));
    await expect.poll(() => useVault.getState().unsaved).toBe(0);
    expect(useVault.getState().items.find((item) => item.id === a.id)?.title).toBe(
      "退避中の下書き",
    );
  } finally {
    hidden.mockRestore();
  }
});
