import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import * as v from "valibot";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  activeStore,
  closeAccountStore,
  lockVault,
  openAccountStore,
  openVault,
  useVault,
} from "@/application/vault.client";
import { createQueryClient } from "@/ui/query-client";
import WorkspaceSettings from "@/ui/workspaces/workspace-settings.client";
import { createItem } from "@veylo/core";
import {
  encryptItem,
  createWorkspaceOffer,
  generateRecoveryKey,
  newWorkspace,
  rotateWorkspace,
  setupVault,
  unlockWorkspaces,
  workspaceKeyBytes,
  wrapWorkspaceKey,
} from "@veylo/crypto";
import {
  keyBundleSchema,
  PQ_REVIEW,
  requireValue,
  type KeyBundle,
  type Workspace,
} from "@veylo/shared";
import { deleteAllAccountStores, registerAccount } from "@veylo/storage";
import { jsonBody, routeFetch } from "../../../../../tests/fixtures/http";
import legacy from "../../../../../tests/fixtures/legacy-backup.json";
import { testSession } from "../../../../../tests/fixtures/session";
import css from "@/styles.css?inline";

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

function createPathMatchFetch(path: string, matchBody: unknown, fallbackBody: unknown) {
  return vi.fn(async (url: string, _init?: RequestInit) =>
    Response.json(url === path ? matchBody : fallbackBody),
  );
}

function createInvitationsFetch(
  invitationsPath: string,
  invitation: { id: string; role: string; expiresAt: number },
) {
  let pending = [invitation];
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url === invitationsPath) return Response.json(pending);
    if (url === `${invitationsPath}/${invitation.id}` && init?.method === "DELETE") {
      pending = [];
      return Response.json({ ok: true });
    }
    return Response.json([]);
  });
}

function createRetryMembersFetch(
  pendingApproval: ReturnType<typeof Promise.withResolvers<Response>>,
  member: { id: string; userId: string; role: string },
) {
  let memberAttempt = 0;
  const fetchMock = vi.fn(async (url: string) => {
    if (url === "/api/me") return pendingApproval.promise;
    memberAttempt++;
    if (memberAttempt === 1) return Response.json({ error: "unavailable" }, { status: 500 });
    return Response.json([member]);
  });
  return { fetchMock, getMemberAttempt: () => memberAttempt };
}

function createHeldDraftFetch(setupBundle: KeyBundle, getRemoteWorkspaces: () => Workspace[]) {
  return routeFetch(
    {
      "POST /api/sync": () => Response.json({ error: "WORKSPACE_READ_ONLY" }, { status: 403 }),
      "GET /api/sync": () => Response.json({ events: [], cursor: 0, more: false }),
      "/api/keys": () => Response.json({ bundle: setupBundle, version: 1 }),
      "/api/workspaces": () => Response.json(getRemoteWorkspaces()),
    },
    () => Response.json([]),
  );
}

it("allows only the owner to set member permissions in the workspace settings", async () => {
  const member = { id: crypto.randomUUID(), userId: crypto.randomUUID(), role: "viewer" };
  const path = `/api/workspaces/${workspaceId}/members`;
  const fetch = createPathMatchFetch(path, [member], { ok: true });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ workspaces: [workspace] });
  mount();
  const invitation = page.getByRole("combobox", { name: "招待するメンバーの権限" });
  await expect.element(invitation).toHaveValue("viewer");
  await invitation.selectOptions("editor");
  await expect.element(invitation).toHaveValue("editor");
  const permission = page.getByRole("combobox", { name: "名称未設定 の権限" });
  await expect.element(permission).toHaveValue("viewer");
  await permission.selectOptions("editor");
  await expect.element(permission).toHaveValue("editor");
  expect(fetch.mock.calls.map(([url]) => url)).toStrictEqual([path, `${path}/${member.id}`]);
  expect(jsonBody(fetch.mock.calls[1][1])).toStrictEqual({ role: "editor" });
});

it.for([
  { role: "viewer" as const, roleLabel: "閲覧のみ" },
  { role: "editor" as const, roleLabel: "編集可" },
])(
  "lists the owner and members without exposing owner controls to a $role",
  async ({ role, roleLabel }) => {
    const ownerId = crypto.randomUUID();
    const member = { id: crypto.randomUUID(), userId: bundle.id, role };
    const path = `/api/workspaces/${workspaceId}/members`;
    const fetch = vi.fn(async () => Response.json([member]));
    vi.stubGlobal("fetch", fetch);
    useVault.setState({
      workspaces: [{ ...workspace, ownerId, role, membershipId: member.id }],
    });
    mount();
    await expect.element(page.getByText("名称未設定", { exact: true }).first()).toBeVisible();
    await expect.element(page.getByText("· 所有者", { exact: true })).toBeVisible();
    await expect.element(page.getByText("名称未設定（自分）", { exact: true })).toBeVisible();
    await expect.element(page.getByText(`· ${roleLabel}`, { exact: true })).toBeVisible();
    await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "招待リンクを発行" }))
      .not.toBeInTheDocument();
    const leave = page.getByRole("button", { name: "ワークスペースから脱退", exact: true });
    await leave.click();
    const confirm = page.getByRole("button", { name: "パスキーで確認して脱退" });
    await expect.element(confirm).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(confirm).not.toBeInTheDocument();
    await expect.element(leave).toHaveFocus();
    expect(fetch.mock.calls).toHaveLength(1);
    expect(fetch).toHaveBeenCalledWith(path, expect.anything());
  },
);

it("lists and cancels a specific pending invitation as the owner", async () => {
  const invitation = {
    id: crypto.randomUUID(),
    role: "viewer",
    expiresAt: Date.now() + 86_400_000,
  };
  const invitations = `/api/workspaces/${workspaceId}/invitations`;
  const fetch = createInvitationsFetch(invitations, invitation);
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ workspaces: [workspace] });
  mount();
  await page.getByRole("button", { name: "未使用の招待を管理" }).click();
  const cancel = page.getByRole("button", { name: `招待 ${invitation.id} を取り消す` });
  await expect.element(cancel).toBeVisible();
  await cancel.click();
  await expect.element(cancel).not.toBeInTheDocument();
  await expect.element(page.getByText("未使用の招待はありません。")).toBeVisible();
  await expect.element(page.getByText("招待を取り消しました")).toBeVisible();
});

it("shows the owner's recovery action while writes are paused after a leave", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json([])),
  );
  useVault.setState({ workspaces: [{ ...workspace, rotationPending: true }] });
  mount();
  await expect.element(page.getByText(/共有鍵の更新までクラウドへの書き込みを停止/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "名前を保存" })).toBeDisabled();
  const recoveryAction = PQ_REVIEW
    ? "メンバーを維持して鍵を更新"
    : "全員への共有を停止して鍵を更新";
  await expect.element(page.getByRole("button", { name: recoveryAction })).toBeEnabled();
  await expect
    .element(page.getByRole("button", { name: "ワークスペースから脱退", exact: true }))
    .not.toBeInTheDocument();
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

it.for([
  { reason: "unmount", trigger: () => flushSync(() => root.render(null)) },
  {
    reason: "unapproved",
    trigger: () => flushSync(() => useVault.setState({ session: testSession(false) })),
  },
])(
  "cancels pending member requests after $reason without reporting an error",
  async ({ trigger }) => {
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
    trigger();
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
  const { fetchMock: fetch, getMemberAttempt } = createRetryMembersFetch(pendingApproval, member);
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
    .element(page.getByRole("combobox", { name: "名称未設定 の権限" }))
    .toHaveValue("viewer");
  expect(getMemberAttempt()).toBe(2);
});

it.for([
  {
    failure: "forbidden" as const,
    settle: (deferred: ReturnType<typeof Promise.withResolvers<Response>>) =>
      deferred.resolve(Response.json({ error: "forbidden" }, { status: 403 })),
  },
  {
    failure: "network" as const,
    settle: (deferred: ReturnType<typeof Promise.withResolvers<Response>>) =>
      deferred.reject(new TypeError("Network error")),
  },
])(
  "distinguishes loading, $failure failure and an empty successful member list",
  async ({ settle }) => {
    const first = Promise.withResolvers<Response>();
    const fetch = vi.fn(async () => Response.json([]));
    fetch.mockReturnValueOnce(first.promise);
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ workspaces: [workspace] });
    mount();
    const owner = page.getByText("名称未設定（自分）", { exact: true });
    await expect.element(page.getByText("メンバー一覧を取得しています…")).toBeVisible();
    await expect.element(owner).not.toBeInTheDocument();
    settle(first);
    await expect.element(page.getByText("メンバー一覧を取得できませんでした。")).toBeVisible();
    await expect.element(owner).not.toBeInTheDocument();
    await page.getByRole("button", { name: "メンバー一覧を更新" }).click();
    await expect.element(owner).toBeVisible();
    await expect
      .element(page.getByText("メンバー一覧を取得できませんでした。"))
      .not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);

it("preserves members query and invitation link across workspace renames without duplicate fetches", async () => {
  const member = { id: crypto.randomUUID(), userId: crypto.randomUUID(), role: "viewer" };
  const membersPath = `/api/workspaces/${workspaceId}/members`;
  const fetch = createPathMatchFetch(membersPath, [member], { ok: true });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ workspaces: [workspace] });
  mount();
  await expect
    .element(page.getByRole("combobox", { name: "名称未設定 の権限" }))
    .toHaveValue("viewer");
  flushSync(() => useVault.setState({ workspaces: [{ ...workspace, name: "Renamed Team" }] }));
  await expect.element(page.getByLabelText("ワークスペース名")).toHaveValue("Renamed Team");
  expect(fetch.mock.calls.filter(([url]) => url === membersPath)).toHaveLength(1);
});

async function setupLocalDraftVault() {
  const recoveryKey = generateRecoveryKey();
  const setup = await setupVault(recoveryKey);
  setup.vakBytes.fill(0);
  const store = await openAccountStore(setup.bundle.id);
  registerAccount(setup.bundle.id, "local", true);
  useVault.reset({ phase: "setup", accountId: setup.bundle.id, hasLocalVault: true });
  await store.meta.put({ key: "bundle", value: setup.bundle });
  return { recoveryKey, setup, store };
}

it("reports held drafts queued for sync without an acknowledgement and keeps originals after copying", async () => {
  const { recoveryKey, setup } = await setupLocalDraftVault();
  await openVault(recoveryKey);

  const ownerId = crypto.randomUUID();
  const created = await newWorkspace(setup.bundle, setup.keys, "旧チーム");
  const base: Workspace = {
    ...created,
    ownerId,
    role: "editor",
    membershipId: crypto.randomUUID(),
    joinedKeyVersion: 1,
  };
  await unlockWorkspaces(setup.keys, setup.bundle, [base]);
  const draft = { ...createItem(), title: "未送信の下書き" };
  await requireValue(activeStore()).save(
    await encryptItem(requireValue(setup.keys.get(created.id)), created.id, 1, draft.id, draft),
  );
  const rotated = await rotateWorkspace(setup.bundle, setup.keys, base);
  const newMembership = crypto.randomUUID();
  const rejoined: Workspace = {
    ...rotated,
    role: "editor",
    membershipId: newMembership,
    joinedKeyVersion: 2,
    access: await wrapWorkspaceKey(
      setup.bundle,
      setup.keys,
      created.id,
      await workspaceKeyBytes(setup.keys, setup.bundle, rotated),
      rotated.history,
      newMembership,
    ),
  };
  await requireValue(activeStore()).meta.put({ key: "workspaces", value: [rejoined] });
  await lockVault();
  await openVault(recoveryKey);
  let remoteWorkspaces = [rejoined];
  const fetch = createHeldDraftFetch(setup.bundle, () => remoteWorkspaces);
  vi.stubGlobal("fetch", fetch);
  useVault.setState({
    session: { ...testSession(), userId: setup.bundle.id },
    workspaceId: setup.bundle.vaults[0].id,
  });

  mount();
  await expect.element(page.getByText(/「旧チーム」に未送信の下書き/)).toBeVisible();
  await expect.element(page.getByText("未送信の下書き")).toBeVisible();
  await page.getByRole("button", { name: "共有の送信待ちに追加" }).click();
  await expect
    .element(
      page.getByText(
        "下書きを再暗号化して送信待ちに追加しました。画面上部の同期ステータスで確認できます。",
      ),
    )
    .toBeVisible();
  await expect.poll(() => useVault.getState().syncStatus).toBe("同期を再試行します");
  expect(fetch).toHaveBeenCalledWith("/api/sync", expect.objectContaining({ method: "POST" }));
  const queued = await requireValue(activeStore()).queueByVault(created.id);
  expect(queued.map(({ item }) => ({ id: item.id, keyVersion: item.keyVersion }))).toStrictEqual([
    { id: draft.id, keyVersion: 2 },
  ]);
  await expect.element(page.getByText(/「旧チーム」に未送信の下書き/)).not.toBeInTheDocument();

  await unlockWorkspaces(setup.keys, setup.bundle, [rejoined]);
  const revokedDraft = { ...createItem(), title: "退会後の下書き" };
  await requireValue(activeStore()).save(
    await encryptItem(
      requireValue(setup.keys.get(created.id)),
      created.id,
      2,
      revokedDraft.id,
      revokedDraft,
    ),
  );
  remoteWorkspaces = [];
  await requireValue(activeStore()).meta.put({
    key: "workspaces",
    value: [{ ...rejoined, revoked: true }],
  });
  await lockVault();
  await openVault(recoveryKey);
  useVault.setState({
    session: { ...testSession(), userId: setup.bundle.id },
    workspaceId: setup.bundle.vaults[0].id,
  });
  await expect.element(page.getByRole("list").getByText("退会後の下書き")).toBeVisible();
  await page.getByRole("button", { name: "個人保管庫へコピー" }).click();
  await expect
    .element(page.getByText("下書きを個人保管庫へコピーしました。元の下書きはこの端末に残ります。"))
    .toBeVisible();
  expect(await requireValue(activeStore()).items.get(revokedDraft.id)).toBeDefined();
  await expect.element(page.getByRole("list").getByText("退会後の下書き")).toBeVisible();
  expect(useVault.getState().items.map((item) => item.title)).toContain("退会後の下書き");
});

it("reports zero copies when the only held draft is a deletion", async () => {
  const { recoveryKey, setup, store } = await setupLocalDraftVault();
  const created = await newWorkspace(setup.bundle, setup.keys, "旧チーム");
  await unlockWorkspaces(setup.keys, setup.bundle, [created]);
  const deleted = { ...createItem(), title: "削除済みの下書き" };
  const key = requireValue(setup.keys.get(created.id));
  const item = await encryptItem(key, created.id, 1, deleted.id, deleted, true);
  await store.save(item);
  await store.meta.put({
    key: "workspaces",
    value: [{ ...created, ownerId: crypto.randomUUID(), revoked: true }],
  });
  await openVault(recoveryKey);

  const personalVaultId = setup.bundle.vaults[0].id;
  const previous = await store.itemsByVault(personalVaultId);
  mount();
  await expect.element(page.getByText("削除済みの下書き")).toBeVisible();
  await page.getByRole("button", { name: "個人保管庫へコピー" }).click();
  await expect.element(page.getByText("個人保管庫へのコピーは 0 件でした。")).toBeVisible();
  await expect.element(page.getByText(/個人保管庫へコピーしました/)).not.toBeInTheDocument();
  expect(await store.itemsByVault(personalVaultId)).toStrictEqual(previous);
  expect((await store.queueByVault(created.id)).map((draft) => draft.item)).toStrictEqual([item]);
});

it("requires a selection and offers a keyboard-cancellable confirmation for batch removal", async () => {
  const members = ["viewer", "editor"].map((role) => ({
    id: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    role,
  }));
  const fetch = vi.fn(async () => Response.json(members));
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ workspaces: [workspace] });
  mount();

  const remove = page.getByRole("button", { name: "選択したメンバーを削除" });
  await expect.element(remove).toBeDisabled();
  const checkboxes = page.getByRole("checkbox", { name: "名称未設定 を選択" });
  for (let index = 0; index < members.length; index++) {
    await checkboxes.nth(index).click();
  }
  await remove.click();
  await expect
    .element(
      page.getByText(`アクセスを失うアカウント ${members.map(({ userId }) => userId).join("、")}`),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "配布先を確認" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "配布先を確認" })).not.toBeInTheDocument();
  await expect.element(remove).toHaveFocus();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.for(["app", "app dark"])(
  "shows admission scope before signing on mobile (%s)",
  async (theme) => {
    const sheet = document.createElement("style");
    sheet.textContent = css;
    document.head.append(sheet);
    const width = window.innerWidth;
    const height = window.innerHeight;
    try {
      await page.viewport(390, 844);
      container.className = theme;
      vi.stubGlobal("fetch", async () => Response.json([]));
      useVault.setState({ workspaces: [{ ...workspace, grantRequired: true }] });
      mount();
      await page.getByText("端末を指定して招待", { exact: true }).click();
      await expect
        .element(page.getByRole("combobox", { name: "参加時の権限" }))
        .toHaveValue("viewer");
      await page.getByText("端末別の招待に応答", { exact: true }).click();
      const input = page.getByRole("textbox", { name: "所有者から受け取った招待コード" });
      const sign = page.getByRole("button", { name: "所有者を照合して参加要求に署名" });
      await input.fill("invalid");
      await expect.element(sign).not.toBeInTheDocument();
      const offer = createWorkspaceOffer({
        workspaceId: crypto.randomUUID(),
        ownerId: crypto.randomUUID(),
        ownerDeviceId: crypto.randomUUID(),
        role: "editor",
        ownerKeyFingerprint: "A".repeat(43),
        previousCheckpointDigest: "B".repeat(43),
      });
      await input.fill(JSON.stringify(offer));
      await expect.element(sign).toBeVisible();
      const details = sign.element().closest("details");
      expect(details?.textContent).toContain("過去の履歴と添付");
      expect(details?.textContent).toContain(offer.ownerKeyFingerprint);
      expect(details?.textContent).toContain("編集可");
      expect(requireValue(details).scrollWidth).toBeLessThanOrEqual(390);
      expect(sign.element().getBoundingClientRect().right).toBeLessThanOrEqual(390);
    } finally {
      sheet.remove();
      await page.viewport(width, height);
    }
  },
);
