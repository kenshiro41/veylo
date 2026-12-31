import { test, expect } from "@playwright/test";
import {
  createVault,
  passkey,
  register,
  registerFixtureHooks,
} from "../fixtures/browser/veylo.fixture";

registerFixtureHooks();

test("未ログインで発行時のメモだけを閲覧でき、停止後は取得できない", async ({ page, browser }) => {
  const recovery = await createVault(page);
  await expect(page.getByRole("button", { name: "閲覧リンクを管理" })).toHaveCount(0);
  await passkey(page);
  await register(page, recovery);
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  const title = "スナップショットのタイトル";
  const body = "private snapshot text";
  await page.getByLabel("ページタイトル").fill(title);
  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await editor.click();
  await page.keyboard.type(body);
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await page.getByRole("listbox").getByRole("option", { name: /^画像/ }).click();
  await page.getByLabel("画像をアップロード", { exact: true }).setInputFiles({
    name: "private.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQTX4NAAIkAXSaGkHUAAAAAElFTkSuQmCC",
      "base64",
    ),
  });
  await expect(page.getByRole("img", { name: "private.png" })).toHaveJSProperty("naturalWidth", 1);
  const manage = page.getByRole("button", { name: "閲覧リンクを管理" });
  await manage.click();
  const posted = page.waitForRequest(
    (req) => req.url().endsWith("/api/shares") && req.method() === "POST",
  );
  await page.getByRole("button", { name: "リンクを発行" }).click();
  await expect(page.getByLabel("閲覧リンク", { exact: true })).toBeVisible();
  const link = await page.getByLabel("閲覧リンク", { exact: true }).inputValue();
  const url = new URL(link);
  expect(url.hash).toMatch(/^#[\w-]{43}$/);
  const payload = (await posted).postData();
  for (const secret of [title, body, "private.png", "veylo-file:", url.hash.slice(1)]) {
    expect(payload).not.toContain(secret);
  }
  await page.getByRole("dialog").getByLabel("閉じる").click();
  await page.getByLabel("ページタイトル").fill("後から編集");
  const guest = await browser.newPage();
  const requests: string[] = [];
  guest.on("request", (request) => requests.push(request.url()));
  const endpoint = `${url.origin}/api/shares/${url.pathname.slice(3)}`;
  await guest.route(endpoint, (route) => route.abort(), { times: 1 });
  const response = await guest.goto(link);
  expect(response?.headers()["cache-control"]).toContain("no-store");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  expect(response?.headers()["x-robots-tag"]).toContain("noindex");
  await expect(guest.getByRole("alert")).toContainText("通信エラー");
  expect(guest.url()).not.toContain("#");
  await guest.getByRole("button", { name: "再試行" }).click();
  await expect(guest.getByRole("heading", { name: title })).toBeVisible();
  await expect(guest.locator(".bn-editor")).toContainText(body);
  await expect(guest.locator(".bn-editor")).toHaveAttribute("contenteditable", "false");
  await expect(guest.getByRole("img", { name: "private.png" })).toHaveJSProperty("naturalWidth", 1);
  expect(guest.url()).not.toContain("#");
  expect(requests.filter((request) => new URL(request).pathname.startsWith("/api/"))).toEqual([
    endpoint,
    endpoint,
  ]);
  await guest.goto("about:blank");
  await guest.goto(link.replace(url.hash, "#invalid"));
  await expect(guest.getByRole("alert")).toContainText("開けません");
  const unavailable = await guest.getByRole("alert").textContent();
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  const settings = page.getByRole("button", { name: "設定とセキュリティ", exact: true });
  const security = page.getByRole("tab", { name: "セキュリティと復旧" });
  await settings.click();
  await security.click();
  await page.getByRole("button", { name: "発行済みの閲覧リンク" }).click();
  const dialog = page.getByRole("dialog", { name: "発行済みの閲覧リンク" });
  await expect(dialog).toContainText("まで");
  await dialog.getByRole("button", { name: "後から編集" }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("後から編集");
  await settings.click();
  await page.getByRole("tab", { name: "ワークスペース", exact: true }).click();
  await page.getByLabel("新しいワークスペース名").fill("チームA");
  await page.getByRole("button", { name: "ワークスペースを作成", exact: true }).click();
  await expect(page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
    "チームA",
  );
  await security.click();
  await page.getByRole("button", { name: "個人保管庫に切り替えて閲覧リンクを管理" }).click();
  await expect(dialog).toContainText("後から編集");
  await page.getByRole("button", { name: "共有を停止" }).click();
  await expect(page.getByRole("button", { name: "共有を停止" })).toHaveCount(0);
  await expect(dialog).toContainText("有効な閲覧リンクはありません");
  await guest.goto("about:blank");
  await guest.goto(link);
  await expect(guest.getByRole("alert")).toHaveText(unavailable ?? "");
  await expect(guest.getByRole("button", { name: "再試行" })).toHaveCount(0);
  await guest.close();
});
