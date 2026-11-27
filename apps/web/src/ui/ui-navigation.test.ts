import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { openVault, save, useVault } from "@/application/vault.client";
import { registerFixtureHooks, initial, workspace } from "@/ui/ui.fixture";
registerFixtureHooks();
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
  const allNotes = page.getByRole("button", { name: /すべてのメモ/ });
  const favorites = page.getByRole("button", { name: "お気に入り", exact: true });
  await expect.element(allNotes).toHaveAttribute("aria-pressed", "true");
  await expect.element(favorites).toHaveAttribute("aria-pressed", "false");
  await favorites.click();
  await expect.element(allNotes).toHaveAttribute("aria-pressed", "false");
  await expect.element(favorites).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .not.toMatchTextContent(/Beta/);
  await allNotes.click();
  await expect.element(allNotes).toHaveAttribute("aria-pressed", "true");
  const personalTag = page.getByRole("button", { name: /personal/ });
  await expect.element(personalTag).toHaveAttribute("aria-pressed", "false");
  await personalTag.click();
  await expect.element(personalTag).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .not.toMatchTextContent(/Alpha/);
  await page.getByRole("button", { name: "解除", exact: true }).click();
  await expect.element(personalTag).toHaveAttribute("aria-pressed", "false");
  await page.getByLabelText("ページタイトル").fill("Renamed Alpha");
  await page.getByRole("button", { name: "タグ", exact: true }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill("work, , new");
  await page.getByRole("option", { name: "「work, , new」を追加", exact: true }).click();
  await page.getByLabelText("ページタイトル").click();
  await page.getByRole("button", { name: "お気に入りに切り替え", exact: true }).click();
  await page.getByRole("button", { name: "ページアイコンを変更", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect.poll(() => useVault.getState().phase).toBe("locked");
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
  await save({ ...b, blocks: searchSample });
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
const searchSample = [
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
  { type: "video", props: { url: "veylo-file:video", name: "動画.mp4", showPreview: false } },
];
