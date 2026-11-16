import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { page, userEvent } from "vitest/browser";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { version as appVersion } from "../../../../package.json";
import App from "./app.client";
import { db, lockVault, openVault, save, useVault } from "../application/vault.client";
import { createItem } from "@veylo/core";
import { setup, encryptAttachment, encryptItem } from "@veylo/crypto";
import "../styles.css";

let root: Root;
let container: HTMLDivElement;
let viewport: HTMLMetaElement;
let initial: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  initial = await setup("component test master password");
});
beforeEach(async () => {
  await db.open();
  localStorage.clear();
  useVault.setState(useVault.getInitialState(), true);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })),
  );
  container = document.createElement("div");
  viewport = document.createElement("meta");
  viewport.name = "viewport";
  viewport.content = "width=device-width, initial-scale=1, interactive-widget=resizes-content";
  document.head.appendChild(viewport);
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  flushSync(() => root.unmount());
  await lockVault();
  await db.delete();
  container.remove();
  viewport.remove();
  useVault.setState(useVault.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const mount = () => flushSync(() => root.render(createElement(App)));

async function workspace() {
  await db.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey, true);
  const a = {
    ...createItem(),
    id: "00000000-0000-4000-8000-000000000001",
    title: "Alpha",
    favorite: true,
    tags: ["work"],
  };
  const b = {
    ...createItem(a.id),
    id: "00000000-0000-4000-8000-000000000002",
    title: "Beta",
    tags: ["personal"],
  };
  await save(a);
  await save(b);
  await lockVault();
  mount();
  await expect
    .element(page.getByRole("heading", { name: "保管庫を解除", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "復旧キーで解除する", exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(initial.recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Alpha");
  return { a, b };
}

it("shows password mismatch errors, permits recovery, and clears secrets when locking", async () => {
  mount();
  await expect
    .element(page.getByRole("heading", { name: "保管庫を作成", exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
  expect(localStorage.getItem("veylo-theme")).toBe("dark");
  await page
    .getByLabelText("マスターパスワード", { exact: true })
    .fill("component test master password");
  await page.getByLabelText("マスターパスワード（確認）").fill("different master password");
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/パスワードが一致しません/);
  expect(await db.bundle()).toBeUndefined();
  await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
  await page.getByLabelText("マスターパスワード（確認）").fill("component test master password");
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toMatchTextContent(/復旧キーを保管してください/);
  const key = document.querySelector(".recovery-key")!.textContent!;
  expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await page.getByRole("button", { name: "安全な場所に保管しました", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("使い方");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect
    .element(page.getByRole("heading", { name: "保管庫を解除", exact: true }))
    .toBeVisible();
  expect(document.body.textContent).not.toContain(key);
  expect(document.querySelector(".bn-editor")).toBeNull();
});

it("downloads authenticated cloud pages immediately after unlocking an empty local vault", async () => {
  await db.meta.put({ key: "bundle", value: initial.bundle });
  const item = { ...createItem(), title: "Remote page after unlock" };
  const vault = initial.bundle.vaults[0];
  const encrypted = await encryptItem(initial.keys.get(vault.id)!, vault.id, 1, item.id, item);
  const event = { item: encrypted, mutationId: encrypted.revisionId, cursor: 1, version: 1 };
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/me") return Response.json({ userId: initial.bundle.id, approved: true });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      if (path === "/api/turnstile/status") return Response.json({ ok: true });
      return Response.json({ events: [event], cursor: 1, more: false });
    }),
  );
  mount();
  await expect.poll(() => useVault.getState().syncStatus).toBe("保管庫を解除して同期してください");
  expect(await db.items.count()).toBe(0);
  await page.getByRole("button", { name: "復旧キーで解除する", exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(initial.recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect.poll(() => useVault.getState().items[0]?.title, { timeout: 5000 }).toBe(item.title);
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue(item.title);
  expect((await db.items.get(item.id))?.item).toEqual(encrypted);
});

it("renders untrusted page fields and rich text without executing HTML or unsafe links", async () => {
  const attack = '<img src=x onerror="alert(1)"><svg onload="alert(2)"></svg>';
  const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  await db.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey, true);
  const item = {
    ...createItem(),
    title: attack,
    icon: "<svg/onload=1>",
    tags: ['<img src=x onerror="alert(7)">'],
    blocks: [
      { type: "paragraph", content: attack },
      ...[
        "javascript:alert(3)",
        "JaVaScRiPt:alert(4)",
        "java\nscript:alert(5)",
        "data:text/html,<script>alert(6)</script>",
      ].map((href, index) => ({
        type: "paragraph",
        content: [{ type: "link", href, content: `unsafe link ${index}` }],
      })),
      {
        type: "paragraph",
        content: [{ type: "link", href: "https://example.com/", content: "safe link" }],
      },
    ],
  };
  await save(item);
  mount();
  await page.getByRole("navigation", { name: "ページ一覧" }).getByRole("button").click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue(attack);
  await expect.poll(() => container.querySelector(".bn-editor")?.textContent).toContain(attack);
  expect(container.querySelector("[onerror], [onload], script")).toBeNull();
  for (let index = 0; index < 4; index++) {
    const link = page.getByRole("link", { name: `unsafe link ${index}`, exact: true });
    await expect.element(link).toHaveAttribute("href", "");
    await link.click();
  }
  await expect
    .element(page.getByRole("link", { name: "safe link", exact: true }))
    .toHaveAttribute("href", "https://example.com/");
  expect(alert).not.toHaveBeenCalled();
  expect(open.mock.calls.every(([url]) => url === location.href)).toBe(true);
});

it("filters collapsed descendants, tags and favorites and persists edits through the UI", async () => {
  const { a, b } = await workspace();
  await page.getByRole("button", { name: "Alphaの子ページを折りたたむ", exact: true }).click();
  await page.getByLabelText("ページを検索").fill("Beta");
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .toMatchTextContent(/Beta/);
  await page.getByLabelText("ページを検索").fill("no match");
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .toMatchTextContent(/見つかりませんでした/);
  await page.getByLabelText("ページを検索").fill("");
  await page.getByRole("button", { name: "Alphaの子ページを展開", exact: true }).click();
  await page.getByRole("button", { name: "お気に入り", exact: true }).click();
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .not.toMatchTextContent(/Beta/);
  await page.getByRole("button", { name: /すべてのメモ/ }).click();
  await page.getByRole("button", { name: /personal/ }).click();
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .not.toMatchTextContent(/Alpha/);
  await page.getByRole("button", { name: "解除", exact: true }).click();
  await page.getByLabelText("ページタイトル").fill("Renamed Alpha");
  await page.getByRole("button", { name: "タグ", exact: true }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill("work, , new");
  await page.getByRole("option", { name: "「work, , new」を追加", exact: true }).click();
  await page.getByLabelText("ページタイトル").click();
  await page.getByRole("button", { name: "お気に入りに切り替え", exact: true }).click();
  await page.getByRole("button", { name: "ページアイコンを変更", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === a.id)).toMatchObject({
    title: "Renamed Alpha",
    tags: ["work", "new"],
    favorite: false,
    icon: "🌿",
  });
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
});

it("searches page bodies without case sensitivity and restores the unfiltered hierarchy", async () => {
  const { a } = await workspace();
  await save({ ...a, blocks: [{ type: "paragraph", content: "Unique body content" }] });
  await page.getByLabelText("ページを検索").fill("UNIQUE BODY");
  const navigation = page.getByRole("navigation", { name: "ページ一覧" });
  await expect.element(navigation).toMatchTextContent(/Alpha/);
  await expect.element(navigation).not.toMatchTextContent(/Beta/);
  await page.getByLabelText("ページを検索").fill("");
  await expect.element(navigation).toMatchTextContent(/Alpha.*Beta/);
});

it("searches visible phrases across formatting, links, nested blocks and table cells", async () => {
  const { b } = await workspace();
  await save({
    ...b,
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Hello ", styles: {} },
          { type: "text", text: "world", styles: { bold: true } },
          {
            type: "link",
            href: "https://example.com",
            content: [
              { type: "text", text: " and a ", styles: {} },
              { type: "text", text: "link", styles: { italic: true } },
            ],
          },
          { type: "text", text: ' with "quotes" and C:\\notes', styles: {} },
        ],
        children: [{ type: "bulletListItem", content: "Nested sentence" }],
      },
      {
        type: "table",
        content: {
          type: "tableContent",
          rows: [
            {
              cells: [
                [
                  { type: "text", text: "Legacy ", styles: {} },
                  { type: "text", text: "cell", styles: { italic: true } },
                ],
                "Adjacent cell",
              ],
            },
          ],
        },
      },
      {
        type: "table",
        content: {
          type: "tableContent",
          rows: [
            {
              cells: [
                { type: "tableCell", content: "Modern cell" },
                { type: "tableCell", content: "Another cell" },
              ],
            },
          ],
        },
      },
      {
        type: "file",
        props: { url: "veylo-file:attachment", name: "添付資料.pdf", caption: "説明文" },
      },
      {
        type: "image",
        props: { url: "veylo-file:image", name: "hidden-image-name", caption: "画像の説明" },
      },
      {
        type: "video",
        props: { url: "veylo-file:video", name: "動画.mp4", showPreview: false },
      },
    ],
  });
  const search = page.getByLabelText("ページを検索");
  const navigation = page.getByRole("navigation", { name: "ページ一覧" });
  for (const query of [
    "HELLO WORLD AND A LINK",
    'with "quotes"',
    "C:\\notes",
    "Nested sentence",
    "Legacy cell",
    "Modern cell",
    "添付資料.pdf",
    "説明文",
    "画像の説明",
    "動画.mp4",
  ]) {
    await search.fill(query);
    await expect.element(navigation).toMatchTextContent(/Beta/);
    await expect.element(navigation).not.toMatchTextContent(/Alpha/);
  }
  for (const query of ["sentenceLegacy", "cellAdjacent", "cellAnother", "hidden-image-name"]) {
    await search.fill(query);
    await expect.element(navigation).toMatchTextContent(/見つかりませんでした/);
  }
});

it("excludes block metadata from search while retaining titles, tags and literal body words", async () => {
  const { b } = await workspace();
  await save({
    ...b,
    blocks: [
      {
        id: "internal-block-id",
        type: "paragraph",
        props: { textColor: "red" },
        content: [
          { type: "text", text: "Visible sentence", styles: { bold: true } },
          { type: "link", href: "https://hidden-destination.example", content: "link label" },
        ],
      },
    ],
  });
  const search = page.getByLabelText("ページを検索");
  const navigation = page.getByRole("navigation", { name: "ページ一覧" });
  for (const query of [
    "type",
    "content",
    "paragraph",
    "styles",
    "bold",
    "red",
    "internal-block-id",
    "hidden-destination",
  ]) {
    await search.fill(query);
    await expect.element(navigation).toMatchTextContent(/見つかりませんでした/);
  }
  for (const query of ["BETA", "PERSONAL", "link label"]) {
    await search.fill(query);
    await expect.element(navigation).toMatchTextContent(/Beta/);
    await expect.element(navigation).not.toMatchTextContent(/Alpha/);
  }
  await save({ ...b, blocks: [{ type: "paragraph", content: "type content" }] });
  await search.fill("type content");
  await expect.element(navigation).toMatchTextContent(/Beta/);
});

it("shows a local write failure and retries it from the save status button", async () => {
  const { a } = await workspace();
  vi.spyOn(db, "save").mockRejectedValueOnce(new Error("disk full"));
  await page.getByLabelText("ページタイトル").fill("Retry title");
  await expect.element(page.getByRole("button", { name: "この端末への保存に失敗" })).toBeVisible();
  await page.getByRole("button", { name: "この端末への保存に失敗" }).click();
  await expect.poll(() => useVault.getState().unsaved).toBe(0);
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === a.id)?.title).toBe("Retry title");
});

it("tracks and retries unsaved editor text when IndexedDB rejects its snapshot", async () => {
  const { a } = await workspace();
  await expect.poll(() => document.querySelector(".bn-editor")).not.toBeNull();
  vi.spyOn(db, "save").mockRejectedValueOnce(new Error("disk full"));
  await userEvent.click(document.querySelector<HTMLElement>(".bn-editor")!);
  await userEvent.keyboard("body awaiting local storage");
  expect(useVault.getState().unsaved).toBeGreaterThan(0);
  await expect.element(page.getByRole("button", { name: "この端末への保存に失敗" })).toBeVisible();
  await page.getByRole("button", { name: "この端末への保存に失敗" }).click();
  await expect.poll(() => useVault.getState().unsaved).toBe(0);
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(
    JSON.stringify(useVault.getState().items.find((item) => item.id === a.id)?.blocks),
  ).toContain("body awaiting local storage");
});

it("keeps the unsaved-change warning when a failed editor is unmounted by locking", async () => {
  await workspace();
  await expect.poll(() => document.querySelector(".bn-editor")).not.toBeNull();
  vi.spyOn(db, "save").mockRejectedValue(new Error("disk full"));
  await userEvent.click(document.querySelector<HTMLElement>(".bn-editor")!);
  await userEvent.keyboard("text that cannot be saved");
  await expect.element(page.getByRole("button", { name: "この端末への保存に失敗" })).toBeVisible();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect
    .element(page.getByRole("heading", { name: "保管庫を解除", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("alert").filter({ hasText: "保存できていない変更" }))
    .toBeVisible();
  expect(document.querySelector(".bn-editor")).toBeNull();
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
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /Beta/ })
    .click();
  await parent.click();
  await search.fill("なし");
  await page.getByRole("option", { name: "親ページなし", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBeNull();
});

it("releases an attachment URL that finishes loading after its editor is closed", async () => {
  const { a } = await workspace();
  const vault = initial.bundle.vaults[0];
  const asset = await encryptAttachment(
    initial.keys.get(vault.id)!,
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

it("shows the release version in both the sidebar and settings", async () => {
  await workspace();
  const version = `Veylo ${appVersion}`;
  await expect
    .element(page.getByRole("complementary").getByText(version, { exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await expect.element(page.getByRole("dialog").getByText(version, { exact: true })).toBeVisible();
});

it("fetches device data only when device settings are opened", async () => {
  await workspace();
  flushSync(() => useVault.setState({ selected: null, cloud: true, approved: true }));
  const requests = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([{}]));
  vi.stubGlobal("fetch", requests);
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "バックアップを書き出す" })).toBeVisible();
  await page.getByRole("button", { name: "ワークスペース", exact: true }).click();
  await expect.element(page.getByRole("heading", { name: "現在のワークスペース" })).toBeVisible();
  expect(requests).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "端末管理", exact: true }).click();
  await expect.element(page.getByText("1個の有効なセッション")).toBeVisible();
  expect(requests.mock.calls.map(([url]) => url as unknown)).toEqual([
    "/api/devices",
    "/api/sessions",
  ]);
});

it("isolates password and rotation inputs and discards secrets when leaving a settings section", async () => {
  await workspace();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("button", { name: "鍵と復旧", exact: true }).click();
  await page.getByLabelText("現在のマスターパスワード", { exact: true }).fill("current secret");
  await page.getByLabelText("新しいマスターパスワード（12文字以上）").fill("replacement secret");
  await expect.element(page.getByLabelText("マスターパスワード", { exact: true })).toHaveValue("");
  await page.getByLabelText("マスターパスワード", { exact: true }).fill("rotation secret");
  await page.getByLabelText("復旧キー", { exact: true }).fill("recovery secret");
  await expect
    .element(page.getByLabelText("現在のマスターパスワード", { exact: true }))
    .toHaveValue("current secret");
  await page.getByLabelText("復旧キーで変更する").click();
  await page.getByRole("button", { name: "保管庫", exact: true }).click();
  await expect.element(page.getByLabelText("マスターパスワードで確認")).toHaveValue("");
  await page.getByRole("button", { name: "鍵と復旧", exact: true }).click();
  await expect.element(page.getByLabelText("復旧キーで変更する")).not.toBeChecked();
  for (const input of document.querySelectorAll<HTMLInputElement>('dialog input[type="password"]'))
    expect(input.value).toBe("");
});

it("searches page tags, selects multiple existing tags and saves additions and removals", async () => {
  const { a, b } = await workspace();
  const tags = page.getByRole("button", { name: "タグ", exact: true });
  const search = page.getByRole("combobox", { name: "タグを検索", exact: true });
  await tags.click();
  await expect.element(page.getByRole("option", { name: "work", exact: true })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "personal", exact: true })).toBeVisible();
  await search.fill("ERSON");
  await expect.element(page.getByRole("option", { name: "personal", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "work", exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("option", { name: "personal", exact: true }).click();
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual([
    "work",
    "personal",
  ]);
  await search.fill("personal");
  await expect
    .element(page.getByRole("option", { name: "「personal」を追加", exact: true }))
    .not.toBeInTheDocument();
  await search.fill("新規タグ");
  await page.getByRole("option", { name: "「新規タグ」を追加", exact: true }).click();
  await search.fill("work");
  await page.getByRole("option", { name: "work", exact: true }).click();
  await page.getByLabelText("ページタイトル").click();
  await expect.element(tags).toHaveTextContent("personal, 新規タグ");
  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /Beta/ })
    .click();
  await expect.element(tags).toHaveTextContent("personal");
  await tags.click();
  await expect.element(search).toHaveValue("");
  await page.getByLabelText("ページタイトル").click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual([
    "personal",
    "新規タグ",
  ]);
  expect(useVault.getState().items.find((item) => item.id === b.id)?.tags).toEqual(["personal"]);
});

it.each([
  {
    description: "a tag name exceeds 40 characters",
    query: "あ".repeat(41),
    count: 1,
    message: "タグ名は40文字以内で入力してください。",
  },
  {
    description: "comma-separated additions exceed 20 tags",
    query: "追加1, 追加2",
    count: 19,
    message: "タグは1ページにつき20個まで登録できます。不要なタグを削除してから追加してください。",
  },
  {
    description: "selecting an existing tag exceeds 20 tags",
    query: "personal",
    count: 20,
    message: "タグは1ページにつき20個まで登録できます。不要なタグを削除してから追加してください。",
  },
])(
  "shows an actionable validation message when $description",
  async ({ query, count, message }) => {
    const { a } = await workspace();
    const tags = Array.from({ length: count }, (_, i) => `タグ${i}`);
    await save({ ...a, tags });
    const revisions = await db.revisions.count();
    await page.getByRole("button", { name: "タグ", exact: true }).click();
    await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill(query);
    await page
      .getByRole("option", {
        name: query === "personal" ? query : `「${query}」を追加`,
        exact: true,
      })
      .click();
    const alert = page.getByRole("alert").filter({ hasText: message });
    await expect.element(alert).toBeVisible();
    await expect.element(alert).toHaveTextContent(message);
    expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual(tags);
    expect(await db.revisions.count()).toBe(revisions);
  },
);

it("accepts a corrected 40-character tag at the 20-tag limit and persists it", async () => {
  const { a } = await workspace();
  const tags = Array.from({ length: 19 }, (_, i) => `タグ${i}`);
  await save({ ...a, tags });
  const search = page.getByRole("combobox", { name: "タグを検索", exact: true });
  await page.getByRole("button", { name: "タグ", exact: true }).click();
  await search.fill("あ".repeat(41));
  await page.getByRole("option", { name: `「${"あ".repeat(41)}」を追加`, exact: true }).click();
  await expect
    .element(page.getByRole("alert").filter({ hasText: "タグ名は40文字以内で入力してください。" }))
    .toHaveTextContent("タグ名は40文字以内で入力してください。");
  await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
  await page.getByRole("button", { name: "タグ", exact: true }).click();
  const name = "あ".repeat(40);
  await search.fill(`${name}, タグ0`);
  await page.getByRole("option", { name: `「${name}, タグ0」を追加`, exact: true }).click();
  await page.getByLabelText("ページタイトル").click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === a.id)?.tags).toEqual([...tags, name]);
});

it("loads history, cancels deletion, and confirms deletion without losing child pages", async () => {
  const { a, b } = await workspace();
  await page.getByLabelText("ページタイトル").fill("Updated Alpha");
  await page.getByRole("button", { name: "変更履歴", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toMatchTextContent(/Alpha/);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "削除", exact: true }).click();
  await page.getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Updated Alpha");
  await page.getByRole("button", { name: "削除", exact: true }).click();
  await page.getByRole("button", { name: "削除する", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Beta");
  expect(useVault.getState().items).toEqual([{ ...b, parentId: null }]);
  expect((await db.items.get(a.id))?.item.deleted).toBe(true);
});

it("recovers an import preview after invalid input and encrypts the confirmed import", async () => {
  await workspace();
  await page.getByRole("button", { name: "Notionからインポート", exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "インポート", exact: true }))
    .toBeDisabled();
  const input = page.getByLabelText("Notionエクスポートファイル");
  await input.upload(new File(["bad zip"], "invalid.zip"));
  await expect.element(page.getByRole("dialog").getByRole("alert")).toMatchTextContent(/ZIP/);
  await input.upload(new File(["# Imported\n\nnew content"], "page.md"));
  await expect.element(page.getByRole("dialog")).toMatchTextContent(/1ページ・0\s*件の添付/);
  await page.getByRole("button", { name: "インポート", exact: true }).click();
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Imported");
  expect(useVault.getState().items).toHaveLength(3);
  expect(JSON.stringify(await db.items.toArray())).not.toContain("new content");
});
