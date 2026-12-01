import { expect, test } from "@playwright/test";

const secret = "s".repeat(42) + "A";
const requestId = "r".repeat(42) + "A";
const approvalPath = `/device-approval#v2.${requestId}.${secret}`;

test("scrubs approval links on document navigation from an already running application and through browser history", async ({
  page,
}) => {
  test.skip(!process.env.VEYLO_PWA_TEST, "Run against the production preview");
  const leaked: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes(secret) || request.postData()?.includes(secret))
      leaked.push(request.method());
  });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
  await page.evaluate((path) => {
    const link = document.createElement("a");
    link.href = path;
    link.textContent = "Open external approval link";
    document.body.append(link);
  }, approvalPath);
  await page.getByRole("link", { name: "Open external approval link" }).click();
  await expect(page).toHaveURL(/\/$/u);
  await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/$/u);
  await page.goForward();
  await expect(page).toHaveURL(/\/$/u);
  expect(leaked).toEqual([]);
});

test("scrubs the fragment on a cold approval navigation", async ({ page }) => {
  test.skip(!process.env.VEYLO_PWA_TEST, "Run against the production preview");
  await page.goto(approvalPath);
  await expect(page).toHaveURL(/\/$/u);
  await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
});
