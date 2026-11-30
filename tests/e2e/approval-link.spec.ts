import { expect, test } from "@playwright/test";

const secret = "s".repeat(42) + "A";
const requestId = "r".repeat(42) + "A";
const approvalPath = `/device-approval#v2.${requestId}.${secret}`;

test("approval link is scrubbed before the application starts and before warm navigation observers", async ({
  page,
}) => {
  test.skip(!process.env.VEYLO_PWA_TEST, "Run against the production preview");
  const leaked: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes(secret) || request.postData()?.includes(secret))
      leaked.push(request.method());
  });
  await page.goto(approvalPath);
  await expect(page).toHaveURL(/\/$/u);
  await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
  const observed = await page.evaluate((path) => {
    history.pushState(null, "", path);
    let hash = "not observed";
    window.addEventListener("popstate", () => { hash = location.hash; }, { once: true });
    window.dispatchEvent(new PopStateEvent("popstate"));
    return { hash, current: location.hash };
  }, approvalPath);
  expect(observed).toEqual({ hash: "", current: "" });
  expect(leaked).toEqual([]);
});
