import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { AccountErasureSettings } from "@/ui/settings/account-erasure.client";

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  commit: vi.fn(),
  status: vi.fn(),
  read: vi.fn(),
  reset: vi.fn(),
  report: vi.fn(),
  state: { accountId: "account-a" },
}));

vi.mock("@/application/account/account-erasure.client", () => ({
  accountErasureStatus: mocks.status,
  commitAccountErasure: mocks.commit,
  prepareAccountErasure: mocks.prepare,
  readErasureReceipt: mocks.read,
  resetAccountErasure: mocks.reset,
}));
vi.mock("@/application/vault.client", () => ({
  isCloudAccount: () => true,
  report: mocks.report,
  useVault: (selector: (state: typeof mocks.state) => unknown) => selector(mocks.state),
}));

let mounted: Root | undefined;
afterEach(() => {
  mounted?.unmount();
  document.body.replaceChildren();
  vi.clearAllMocks();
});
function render() {
  document.body.innerHTML = '<div id="root"></div>';
  const root = document.querySelector<HTMLDivElement>("#root");
  if (!root) throw new Error("test root missing");
  mounted = createRoot(root);
  mounted.render(createElement(AccountErasureSettings));
}

it("requires every owned workspace and typed DELETE before committing in canonical order", async () => {
  mocks.read.mockReturnValue(undefined);
  mocks.prepare.mockResolvedValue({
    requestId: "request-a",
    secret: "a".repeat(64),
    workspaceIds: ["z", "a"],
  });
  mocks.commit.mockResolvedValue("pending");
  render();

  await page.getByRole("button", { name: "退会対象を確認" }).click();
  await expect
    .element(
      page.getByRole("checkbox", {
        name: "過去の共同編集を含めてこの共有ワークスペースを消去（z）",
      }),
    )
    .toBeVisible();
  const commit = page.getByRole("button", { name: "退会を確定" });
  await expect.element(commit).toBeDisabled();
  const checks = page.getByRole("checkbox");
  await checks.nth(0).click();
  await expect.element(commit).toBeDisabled();
  await checks.nth(1).click();
  await page.getByRole("textbox", { name: "「DELETE」と入力して確認" }).fill("DELETE");
  await expect.element(commit).not.toBeDisabled();
  await commit.click();
  expect(mocks.commit).toHaveBeenCalledWith("account-a", ["z", "a"]);
});

it("shows a pending status and keeps the receipt available for retry", async () => {
  mocks.read.mockReturnValue({ requestId: "request-b", secret: "b".repeat(64), workspaceIds: [] });
  mocks.status.mockResolvedValue({ status: "pending" });
  render();

  await page.getByRole("button", { name: "処理状況を確認" }).click();
  await expect.element(page.getByText("退会処理は継続中です")).toBeVisible();
  expect(mocks.status).toHaveBeenCalledWith("account-a");
  await expect.element(page.getByRole("button", { name: "処理状況を確認" })).toBeVisible();
});

it("renders a recoverable error when preparation fails", async () => {
  mocks.read.mockReturnValue(undefined);
  mocks.prepare.mockRejectedValue(new Error("未同期・競合中の変更を解決してから退会してください"));
  render();

  await page.getByRole("button", { name: "退会対象を確認" }).click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("未同期・競合中の変更を解決してから退会してください");
  expect(mocks.report).toHaveBeenCalled();
});
