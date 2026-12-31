import { QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import type * as VaultModule from "@/application/vault.client";
import { useVault } from "@/application/vault.client";
import { useAsyncAction } from "@/ui/hooks/use-async-action";
import { createQueryClient, queryKeys } from "@/ui/query-client";
import { api } from "@veylo/api-client";
import type { WorkspaceMember } from "@veylo/shared";
import { WorkspaceMemberList } from "./workspace-member-list.client";
import { WorkspaceSharing } from "./workspace-sharing.client";

const actions = vi.hoisted(() => ({
  preview: vi.fn(),
  rotate: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("@/application/vault.client", async (original) => ({
  ...(await original<typeof VaultModule>()),
  previewWorkspaceRosterChange: actions.preview,
  rotateWorkspaceKeys: actions.rotate,
  stopSharing: actions.stop,
}));
const workspace = { id: crypto.randomUUID(), ownerId: crypto.randomUUID(), metadata: null };
const member = { id: crypto.randomUUID(), userId: crypto.randomUUID(), role: "viewer" as const };
const session = { userId: workspace.ownerId, deviceId: crypto.randomUUID(), approved: true };
const permission = page.getByRole("combobox", { name: / の権限$/ });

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

function mountSharing(connected: boolean, grantRequired = true) {
  const root = mountRoot();
  const client = createQueryClient();
  useVault.reset({ session });
  onTestFinished(() => {
    client.clear();
    useVault.reset();
  });
  function Sharing() {
    const { busy, perform } = useAsyncAction();
    return createElement(WorkspaceSharing, {
      workspace: { ...workspace, grantRequired },
      connected,
      owner: true,
      busy,
      perform,
    });
  }
  flushSync(() =>
    root.render(createElement(QueryClientProvider, { client }, createElement(Sharing))),
  );
  return client;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("does not request members while offline", async () => {
  const list = vi.spyOn(api.v1.workspaces.members, "list").mockResolvedValue([]);
  mountSharing(false);
  await expect.element(page.getByText("接続するとメンバー一覧を取得できます。")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "メンバー一覧を更新" })).toBeDisabled();
  expect(list).not.toHaveBeenCalled();
});

it("distinguishes pending member requests from failures", async () => {
  const request = Promise.withResolvers<WorkspaceMember[]>();
  vi.spyOn(api.v1.workspaces.members, "list").mockReturnValue(request.promise);
  mountSharing(true);
  await expect.element(page.getByText("メンバー一覧を取得しています…")).toBeVisible();
  request.reject(new TypeError("offline"));
  await expect.element(page.getByText("メンバー一覧を取得できませんでした。")).toBeVisible();
});

it("previews both rosters and allows cancellation before rotating keys", async () => {
  vi.spyOn(api.v1.workspaces.members, "list").mockResolvedValue([member]);
  const row = { userId: member.userId, membershipId: member.id };
  actions.preview.mockResolvedValue({
    previous: { members: [{ ...row, role: "viewer" }], recipients: [] },
    approval: { roster: { members: [{ ...row, role: "editor" }], recipients: [] } },
  });
  mountSharing(true);
  await permission.selectOptions("editor");
  const confirmation = page.getByRole("region", { name: "権限変更の確認" });
  await expect
    .element(confirmation.getByRole("region", { name: "変更前" }).getByRole("listitem"))
    .toHaveTextContent(`${member.userId} · ${member.id} · 閲覧のみ`);
  await expect
    .element(confirmation.getByRole("region", { name: "変更後" }).getByRole("listitem"))
    .toHaveTextContent(`${member.userId} · ${member.id} · 編集可`);
  expect(actions.preview).toHaveBeenCalledWith(workspace.id, {
    membershipId: member.id,
    role: "editor",
  });
  await confirmation.getByRole("button", { name: "キャンセル" }).click();
  await expect.element(confirmation).not.toBeInTheDocument();
  expect(actions.rotate).not.toHaveBeenCalled();
});

it("disables grant-based role changes when key review is unavailable", async () => {
  const root = mountRoot();
  root.render(
    createElement(WorkspaceMemberList, {
      workspace: { ...workspace, grantRequired: true },
      owner: true,
      connected: true,
      busy: false,
      ownerDisplay: { label: "owner" },
      rows: [
        {
          ...member,
          label: "member",
          selected: false,
          toggleSelected: vi.fn(),
          changeRole: vi.fn(),
        },
      ],
      searchQuery: "",
      onSearchChange: vi.fn(),
      hasDuplicates: false,
      isError: false,
      isPending: false,
      reviewKeys: false,
    }),
  );
  await expect.element(permission).toBeDisabled();
});

it("clears the scoped member cache only after stop-sharing succeeds", async () => {
  vi.spyOn(api.v1.workspaces.members, "list").mockResolvedValue([member]);
  vi.spyOn(api.v1.workspaces.invitations, "list").mockResolvedValue([]);
  const request = Promise.withResolvers<void>();
  actions.stop.mockReturnValue(request.promise);
  const client = mountSharing(true, false);
  const key = queryKeys.workspaceMembers(session.userId, session.deviceId, workspace.id);
  await expect.element(permission).toBeVisible();
  await page.getByRole("button", { name: "全員への共有を停止して鍵を更新" }).click();
  expect(client.getQueryData(key)).toStrictEqual([member]);
  request.resolve();
  await expect.element(permission).not.toBeInTheDocument();
  expect(client.getQueryData(key)).toStrictEqual([]);
});
