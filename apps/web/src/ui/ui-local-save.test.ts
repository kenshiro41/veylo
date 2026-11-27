import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { lockVault, openVault, save, useVault } from "@/application/vault.client";
import { currentDb, registerFixtureHooks, initial, workspace } from "@/ui/ui.fixture";
import { encryptAttachment } from "@veylo/crypto";
import { version as appVersion } from "../../../../package.json";
import { requireValue } from "../../../../tests/fixtures/required";
registerFixtureHooks();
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
  vi.spyOn(currentDb(), "save").mockRejectedValueOnce(new Error("disk full"));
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
  const saveSpy = vi.spyOn(currentDb(), "save").mockRejectedValue(new Error("disk full"));
  await userEvent.click(requireValue(document.querySelector<HTMLElement>(".bn-editor")));
  await userEvent.keyboard("body awaiting local storage");
  expect(useVault.getState().unsaved).toBeGreaterThan(0);
  const retry = page.getByRole("button", { name: "この端末への保存に失敗" });
  await expect.element(retry).toBeVisible();
  // Keep pending autosaves failing until the user actually clicks retry.
  retry.element().addEventListener("click", () => saveSpy.mockRestore(), { once: true });
  await retry.click();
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
  vi.spyOn(currentDb(), "save").mockRejectedValue(new Error("disk full"));
  await userEvent.click(requireValue(document.querySelector<HTMLElement>(".bn-editor")));
  await userEvent.keyboard("text that cannot be saved");
  await expect.element(page.getByRole("button", { name: "この端末への保存に失敗" })).toBeVisible();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect
    .element(page.getByRole("heading", { name: "保管庫を開く", exact: true }))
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
it("shows the release version in both the sidebar and settings", async () => {
  await workspace();
  const version = `Veylo ${appVersion}`;
  await expect
    .element(page.getByRole("complementary").getByText(version, { exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await expect.element(page.getByRole("dialog").getByText(version, { exact: true })).toBeVisible();
});
