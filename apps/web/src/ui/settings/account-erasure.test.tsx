import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type * as VaultClient from "@/application/vault.client";
import { requireValue } from "@veylo/shared";
import { AccountErasureSettings, ErasureReceipts } from "./account-erasure.client";

type MockReceipt = {
  workspaceIds: string[];
  submitted?: boolean;
};

const fixture = vi.hoisted(() => ({
  accountId: "acc-1" as string | undefined,
  cloud: true,
  receipt: undefined as MockReceipt | undefined,
  submitted: [] as string[],
  prepareAccountErasure: vi.fn<(accountId: string) => Promise<MockReceipt>>(),
  accountErasureStatus: vi.fn<(accountId: string) => Promise<{ status: "pending" | "complete" }>>(),
  commitAccountErasure:
    vi.fn<(accountId: string, workspaceIds: string[]) => Promise<"pending" | "complete">>(),
  resetAccountErasure: vi.fn<(accountId: string) => void>(),
}));

vi.mock("@/application/account/account-erasure.client", () => ({
  accountErasureStatus: fixture.accountErasureStatus,
  submittedAccounts: () => fixture.submitted,
  commitAccountErasure: fixture.commitAccountErasure,
  prepareAccountErasure: fixture.prepareAccountErasure,
  readErasureReceipt: () => fixture.receipt,
  resetAccountErasure: fixture.resetAccountErasure,
}));

vi.mock("@/application/vault.client", async (importOriginal) => {
  const actual = await importOriginal<typeof VaultClient>();
  return {
    ...actual,
    isCloudAccount: () => fixture.cloud,
    useVault: (select: (state: { accountId?: string }) => unknown) =>
      select({ accountId: fixture.accountId }),
  };
});

function setInputValue(input: HTMLInputElement, value: string) {
  Reflect.set(HTMLInputElement.prototype, "value", value, input);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButton(root: ParentNode, label: string) {
  return requireValue(
    [...root.querySelectorAll("button")].find((b) => b.textContent.includes(label)),
  );
}

afterEach(() => {
  fixture.accountId = "acc-1";
  fixture.cloud = true;
  fixture.receipt = undefined;
  fixture.submitted = [];
  fixture.prepareAccountErasure.mockReset();
  fixture.accountErasureStatus.mockReset();
  fixture.commitAccountErasure.mockReset();
  fixture.resetAccountErasure.mockReset();
});

it("prepares, selects workspaces, confirms DELETE, commits, refreshes status, and handles errors/reset", async () => {
  fixture.prepareAccountErasure
    .mockRejectedValueOnce(new Error("準備失敗"))
    .mockResolvedValueOnce({ workspaceIds: ["ws-1"] });
  fixture.commitAccountErasure
    .mockRejectedValueOnce(new Error("確定失敗"))
    .mockResolvedValueOnce("complete");
  fixture.accountErasureStatus
    .mockRejectedValueOnce(new Error("状況取得失敗"))
    .mockResolvedValueOnce({ status: "pending" })
    .mockResolvedValueOnce({ status: "complete" });

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    // Non-cloud returns null
    fixture.cloud = false;
    flushSync(() => root.render(<AccountErasureSettings />));
    expect(host.innerHTML).toBe("");

    // Cloud account: prepare error then success
    fixture.cloud = true;
    flushSync(() => root.render(<AccountErasureSettings />));
    flushSync(() => findButton(host, "退会対象を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("準備失敗");
    });

    flushSync(() => findButton(host, "退会対象を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("ws-1");
    });

    // Toggle checkbox on, off, and on again
    const checkbox = requireValue(host.querySelector<HTMLInputElement>('input[type="checkbox"]'));
    flushSync(() => checkbox.click());
    expect(checkbox.checked).toBe(true);
    flushSync(() => checkbox.click());
    expect(checkbox.checked).toBe(false);
    flushSync(() => checkbox.click());
    expect(checkbox.checked).toBe(true);

    // Enter DELETE and test commit error then success
    const textInput = requireValue(
      host.querySelector<HTMLInputElement>('input:not([type="checkbox"])'),
    );
    flushSync(() => setInputValue(textInput, "DELETE"));
    fixture.receipt = { workspaceIds: ["ws-1"], submitted: false };
    flushSync(() => findButton(host, "退会を確定").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("確定失敗");
    });

    flushSync(() => findButton(host, "退会を確定").click());
    await vi.waitFor(() => {
      expect(fixture.commitAccountErasure).toHaveBeenCalledWith("acc-1", ["ws-1"]);
      expect(host.textContent).toContain("退会処理が完了しました");
    });

    // Refresh status error, pending, then complete
    flushSync(() => findButton(host, "処理状況を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("状況取得失敗");
    });
    flushSync(() => findButton(host, "処理状況を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("退会処理は継続中です");
    });
    flushSync(() => findButton(host, "処理状況を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("退会処理が完了しました");
    });

    // Reset expired preparation
    fixture.prepareAccountErasure.mockResolvedValueOnce({ workspaceIds: [] });
    flushSync(() => findButton(host, "退会対象を確認").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("所有する共有ワークスペースはありません");
    });
    flushSync(() => findButton(host, "期限切れの準備をやり直す").click());
    expect(fixture.resetAccountErasure).toHaveBeenCalledExactlyOnceWith("acc-1");
  } finally {
    root.unmount();
    host.remove();
  }
});

it("renders submitted receipt status checks and ErasureReceipts", async () => {
  fixture.receipt = { workspaceIds: [], submitted: true };
  fixture.submitted = ["acc-old"];
  fixture.accountErasureStatus
    .mockResolvedValueOnce({ status: "pending" })
    .mockResolvedValueOnce({ status: "complete" });

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() =>
      root.render(
        <div>
          <AccountErasureSettings />
          <ErasureReceipts />
        </div>,
      ),
    );
    expect(host.textContent).toContain("退会対象を再確認");
    flushSync(() => findButton(host, "退会の処理状況を確認（acc-old）").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("消去処理中です");
    });
    flushSync(() => findButton(host, "退会の処理状況を確認（acc-old）").click());
    await vi.waitFor(() => {
      expect(host.textContent).toContain("クラウドデータの消去が完了しました");
    });
  } finally {
    root.unmount();
    host.remove();
  }
});
