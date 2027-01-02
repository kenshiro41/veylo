import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  add,
  pageDocument,
  retryLocalSaves,
  switchWorkspace,
  useVault,
} from "@/application/vault.client";
import { currentDb, registerFixtureHooks, initial, workspace } from "@/ui/ui.fixture";
import { newWorkspace } from "@veylo/crypto";

registerFixtureHooks();
const button = (name: string) => page.getByRole("button", { name, exact: true });

async function openDiscussion() {
  await workspace();
  await expect.element(button("ページコメント")).not.toBeInTheDocument();
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  await add();
  await button("ページコメント").click();
  return pageDocument(useVault.getState().items[0].id);
}

it("manages a shared page discussion without changing the page body", async () => {
  const body = (await openDiscussion()).doc.getXmlFragment("body");
  const before = body.toJSON();
  await page.getByLabelText("新しいコメント").fill("   ");
  await expect.element(button("投稿")).toBeDisabled();
  await page.getByLabelText("新しいコメント").fill("この段落を確認してください");
  await button("投稿").click();
  await button("返信").click();
  await page.getByLabelText("返信内容").fill("確認しました");
  await button("返信を送信").click();
  await expect.element(page.getByText("確認しました")).toBeVisible();
  await button("解決").click();
  await expect.element(button("返信")).not.toBeInTheDocument();
  await button("未解決に戻す").click();
  await expect.element(button("返信を閉じる")).toBeVisible();
  await button("スレッドを削除").click();
  await button("返信も含めて削除").click();
  await expect.element(page.getByText("コメントはまだありません")).toBeVisible();
  expect(body.toJSON()).toBe(before);
});

it("keeps a failed post in the page retry queue without offering to post it twice", async () => {
  await openDiscussion();
  vi.spyOn(currentDb(), "save").mockRejectedValueOnce(new Error("disk full"));
  const input = page.getByLabelText("新しいコメント");
  await input.fill("保存を再試行する投稿");
  await button("投稿").click();
  await expect.poll(() => useVault.getState().saveFailed).toBe(true);
  await expect.element(input).toHaveValue("");
  await expect.element(button("投稿")).toBeDisabled();
  await retryLocalSaves();
  await expect.element(page.getByText("保存を再試行する投稿", { exact: true })).toBeVisible();
  expect(useVault.getState().unsaved).toBe(0);
});
