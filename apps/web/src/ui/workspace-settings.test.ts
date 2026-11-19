import { testSession } from "../../../../tests/fixtures/session";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { keyBundleSchema } from "@veylo/shared";
import legacy from "../../../../tests/fixtures/legacy-backup.json";
import { jsonBody } from "../../../../tests/fixtures/http";
import { useVault } from "../application/vault.client";
import WorkspaceSettings from "./workspace-settings.client";

let root: Root;
let container: HTMLDivElement;
const bundle = keyBundleSchema.parse(legacy.bundle);
const workspaceId = crypto.randomUUID();
const workspace = {
  id: workspaceId,
  ownerId: bundle.id,
  name: "Team",
  metadata: null,
  access: { vaultId: bundle.vaults[0].id, keyVersion: 1, wrappedKey: bundle.vaults[0].master },
};

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useVault.setState(
    { ...useVault.getInitialState(), bundle, workspaceId, session: testSession() },
    true,
  );
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  useVault.setState(useVault.getInitialState(), true);
  vi.unstubAllGlobals();
});
const mount = () =>
  flushSync(() => root.render(createElement(WorkspaceSettings, { devices: vi.fn() })));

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
  await expect.element(page.getByLabelText("新しいワークスペース名")).toHaveValue("Upcoming team");
  await expect.element(page.getByRole("button", { name: "ワークスペースを作成" })).toBeDisabled();
});
