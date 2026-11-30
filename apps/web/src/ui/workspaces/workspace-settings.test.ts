import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import * as v from "valibot";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { closeAccountStore, lockVault, useVault } from "@/application/vault.client";
import { createQueryClient } from "@/ui/query-client";
import WorkspaceSettings from "@/ui/workspaces/workspace-settings.client";
import { keyBundleSchema } from "@veylo/shared";
import { deleteAllAccountStores } from "@veylo/storage";
import { jsonBody } from "../../../../../tests/fixtures/http";
import legacy from "../../../../../tests/fixtures/legacy-backup.json";
import { testSession } from "../../../../../tests/fixtures/session";

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;
const bundle = v.parse(keyBundleSchema, legacy.bundle);
const workspaceId = crypto.randomUUID();
const workspace = {
  id: workspaceId,
  ownerId: bundle.id,
  name: "Team",
  metadata: null,
  access: { vaultId: bundle.vaults[0].id, keyVersion: 1, wrappedKey: bundle.vaults[0].master },
};

beforeEach(async () => {
  await deleteAllAccountStores();
  queryClient = createQueryClient();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useVault.reset({
    bundle,
    workspaceId,
    session: { ...testSession(), userId: bundle.id },
  });
});
afterEach(async () => {
  try {
    flushSync(() => root.unmount());
    queryClient.clear();
    await lockVault(false, false);
  } finally {
    closeAccountStore();
    try {
      await deleteAllAccountStores();
    } finally {
      container.remove();
      useVault.reset();
      vi.unstubAllGlobals();
    }
  }
});
const mount = () =>
  flushSync(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(WorkspaceSettings, { devices: vi.fn() }),
      ),
    ),
  );

it("allows only the owner to set member permissions in the workspace settings", async () => {
  const member = { id: crypto.randomUUID(), userId: crypto.randomUUID(), role: "viewer" };
  const path = `/api/workspaces/${workspaceId}/members`;
  const fetch = vi.fn(async (url: string, _init?: RequestInit) =>
    Response.json(url === path ? [member] : { ok: true }),
  );
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ workspaces: [workspace] });
  mount();
  const invitation = page.getByRole("combobox", { name: "招待するメンバーの権限" });
  await expect.element(invitation).toHaveValue("viewer");
  await invitation.selectOptions("editor");
  await expect.element(invitation).toHaveValue("editor");
  const permission = page.getByRole("combobox", { name: `アカウント ${member.userId}` });
  await expect.element(permission).toHaveValue("viewer");
  await permission.selectOptions("editor");
  await expect.element(permission).toHaveValue("editor");
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([path, `${path}/${member.id}`]);
  expect(jsonBody(fetch.mock.calls[1][1])).toEqual({ role: "editor" });
});

it("shows a viewer's own account ID and hides owner actions", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  useVault.setState({
    workspaces: [{ ...workspace, ownerId: crypto.randomUUID(), role: "viewer" }],
  });
  mount();
  await expect.element(page.getByText("共有ワークスペース · 閲覧のみ")).toBeVisible();
  await expect.element(page.getByLabelText("自分のアカウントID")).toHaveValue(bundle.id);
  await expect
    .element(page.getByRole("button", { name: "招待リンクを発行" }))
    .not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});
it("keeps the workspace name entered while checking server-side device approval", async () => {
  const session = { ...testSession(false), userId: bundle.id };
  const fetch = vi.fn(async () => Response.json(session));
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: null });
  mount();
  await expect.element(page.getByRole("button", { name: "パスキーでログイン" })).toBeVisible();
  await page.getByLabelText("新しいワークスペース名").fill("Upcoming team");
  flushSync(() => useVault.setState({ session }));
  await page.getByRole("button", { name: "承認状態を確認" }).click();
  await expect.poll(() => fetch.mock.calls.length).toBe(1);
  await expect.element(page.getByRole("button", { name: "承認状態を確認" })).toBeEnabled();
  await expect.element(page.getByLabelText("新しいワークスペース名")).toHaveValue("Upcoming team");
  await expect.element(page.getByRole("button", { name: "ワークスペースを作成" })).toBeDisabled();
});

it.each(["unmount", "unapproved"])(
  "cancels pending member requests after %s without reporting an error",
  async (reason) => {
    let signal: AbortSignal | null | undefined;
    let cancelled = false;
    const fetch = vi.fn((_url: string, options?: RequestInit) => {
      signal = options?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            cancelled = true;
            reject(signal?.reason);
          },
          { once: true },
        );
      });
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ workspaces: [workspace] });
    mount();
    if (reason === "unmount") flushSync(() => root.render(null));
    else flushSync(() => useVault.setState({ session: testSession(false) }));
    expect(signal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useVault.getState().error).toBe("");
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it("reports a failed member list request and allows refetching members", async () => {
  const pendingSession = { ...testSession(false), userId: bundle.id };
  const pendingApproval = Promise.withResolvers<Response>();
  const member = { id: crypto.randomUUID(), userId: crypto.randomUUID(), role: "viewer" };
  let memberAttempt = 0;
  const fetch = vi.fn(async (url: string) => {
    if (url === "/api/me") return pendingApproval.promise;
    memberAttempt++;
    if (memberAttempt === 1) return Response.json({ error: "unavailable" }, { status: 500 });
    return Response.json([member]);
  });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: pendingSession });
  mount();
  await page.getByRole("button", { name: "承認状態を確認" }).click();
  await expect.poll(() => fetch.mock.calls.length).toBe(1);

  flushSync(() => root.unmount());
  root = createRoot(container);
  useVault.setState({
    session: { ...testSession(), userId: bundle.id },
    workspaces: [workspace],
  });
  mount();
  pendingApproval.resolve(Response.json(pendingSession));
  await vi.waitFor(() => expect(useVault.getState().error).toContain("500"));
  useVault.setState({ error: "" });
  const reloadButton = page.getByRole("button", { name: "メンバー一覧を更新", exact: true });
  await expect.element(reloadButton).toBeEnabled();
  await reloadButton.click();
  await expect
    .element(page.getByRole("combobox", { name: `アカウント ${member.userId}` }))
    .toHaveValue("viewer");
  expect(memberAttempt).toBe(2);
});

it("preserves members query and invitation link across workspace renames without duplicate fetches", async () => {
  const member = { id: crypto.randomUUID(), userId: crypto.randomUUID(), role: "viewer" };
  const membersPath = `/api/workspaces/${workspaceId}/members`;
  const fetch = vi.fn(async (url: string) =>
    Response.json(url === membersPath ? [member] : { ok: true }),
  );
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ workspaces: [workspace] });
  mount();
  await expect
    .element(page.getByRole("combobox", { name: `アカウント ${member.userId}` }))
    .toHaveValue("viewer");
  flushSync(() => useVault.setState({ workspaces: [{ ...workspace, name: "Renamed Team" }] }));
  await expect.element(page.getByLabelText("ワークスペース名")).toHaveValue("Renamed Team");
  expect(fetch.mock.calls.filter(([url]) => url === membersPath)).toHaveLength(1);
});
