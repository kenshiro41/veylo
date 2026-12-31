import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { onTestFinished, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import type * as VaultModule from "@/application/vault.client";
import type { useAsyncAction } from "@/ui/hooks/use-async-action";
import { WorkspaceAdmissionPanel } from "@/ui/workspaces/workspace-admission.client";
import {
  LegacyWorkspaceStopSharing,
  WorkspaceKeyRotation,
} from "@/ui/workspaces/workspace-key-settings.client";

const actions = vi.hoisted(() => ({
  admissionRespond: vi.fn(async () => "signed"),
  departedMembers: vi.fn(async () => [] as { membershipId: string; userId: string }[]),
}));

vi.mock("@/application/vault.client", async (importOriginal) => {
  const original = await importOriginal<typeof VaultModule>();
  return {
    ...original,
    departedWorkspaceMembers: actions.departedMembers,
    workspaceAdmissionActions: {
      ...original.workspaceAdmissionActions,
      respond: actions.admissionRespond,
    },
  };
});

const offer = {
  workspaceId: "11111111-1111-4111-8111-111111111111",
  previousCheckpointDigest: "a".repeat(43),
  ownerId: "22222222-2222-4222-8222-222222222222",
  ownerDeviceId: "33333333-3333-4333-8333-333333333333",
  ownerKeyFingerprint: "b".repeat(43),
  role: "viewer" as const,
  requestId: "44444444-4444-4444-8444-444444444444",
  nonce: "55555555-5555-4555-8555-555555555555",
  expiresAt: Date.now() + 60_000,
};

const perform: ReturnType<typeof useAsyncAction>["perform"] = async (
  action,
  _message,
  completed,
) => {
  const value = await action();
  completed?.(value);
};

function mountRoot() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  onTestFinished(() => {
    root.unmount();
    container.remove();
  });
  return root;
}

it("rejects malformed admission codes and displays a valid offer", async () => {
  const root = mountRoot();
  root.render(createElement(WorkspaceAdmissionPanel, { busy: false, perform }));
  const details = page.getByText("端末別の招待に応答");
  await details.click();
  const input = page.getByRole("textbox");
  await input.fill("%");
  await expect.element(page.getByText("コードの形式を確認してください。")).toBeVisible();
  await input.fill(JSON.stringify(offer));
  await expect.element(page.getByText(/ワークスペース .*閲覧のみ/)).toBeVisible();
  await page.getByRole("button", { name: "所有者を照合して参加要求に署名" }).click();
  await vi.waitFor(() =>
    expect(actions.admissionRespond).toHaveBeenCalledWith(JSON.stringify(offer)),
  );
});

it("keeps stop-sharing unavailable while disconnected", async () => {
  const revoke = vi.fn();
  const root = mountRoot();
  root.render(createElement(LegacyWorkspaceStopSharing, { busy: false, connected: false, revoke }));
  const button = page.getByRole("button", { name: "全員への共有を停止して鍵を更新" });
  await expect.element(button).toBeDisabled();
  await button.click({ force: true });
  expect(revoke).not.toHaveBeenCalled();
});

it("shows an empty departed-member result and supports cancellation", async () => {
  const reload = vi.fn(async () => undefined);
  const root = mountRoot();
  root.render(
    createElement(WorkspaceKeyRotation, {
      workspaceId: offer.workspaceId,
      connected: true,
      selected: [],
      reload,
      allowStop: true,
      rotationPending: true,
      busy: false,
      perform,
    }),
  );
  await userEvent.click(page.getByRole("button", { name: "脱退済みの参加資格を確認" }));
  await expect.element(page.getByText("確認できる脱退済みの参加資格はありません。")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "キャンセル" }));
  await expect
    .element(page.getByText("確認できる脱退済みの参加資格はありません。"))
    .not.toBeInTheDocument();
  expect(actions.departedMembers).toHaveBeenCalledWith(offer.workspaceId);
});
