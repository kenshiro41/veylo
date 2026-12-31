import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import * as v from "valibot";
import { afterEach, assert, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  processAvatarFile,
  validateDecryptedAvatarBytes,
} from "@/application/account/avatar-image.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  closeAccountStore,
  lockVault,
  openAccountStore,
  openVault,
  removeAccountAvatar,
  syncWorkspaceProfiles,
  updateAccountAvatar,
  updateAccountDisplayName,
  useVault,
} from "@/application/vault.client";
import { createQueryClient } from "@/ui/query-client";
import { WorkspaceInvitationDialog } from "@/ui/workspaces/workspace-invitation.client";
import { WorkspaceMentionDirectory } from "@/ui/workspaces/workspace-mention-directory.client";
import { WorkspaceSharing } from "@/ui/workspaces/workspace-sharing.client";
import {
  decryptWorkspaceMemberProfile,
  encryptWorkspaceMemberAvatar,
  encryptWorkspaceMemberProfile,
  generateRecoveryKey,
  newWorkspace,
  rotateWorkspace,
  setupVault,
  unlockWorkspaces,
} from "@veylo/crypto";
import {
  attachmentSchema,
  MAX_AVATAR_BYTES,
  type Workspace,
  type WorkspaceMember,
} from "@veylo/shared";
import { deleteAllAccountStores, registerAccount } from "@veylo/storage";
import { jsonBody } from "../../../../../tests/fixtures/http";
import { testSession } from "../../../../../tests/fixtures/session";

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  await deleteAllAccountStores();
  useVault.reset();
  queryClient = createQueryClient();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  flushSync(() => root.unmount());
  queryClient.clear();
  container.remove();
  await lockVault(false, false);
  closeAccountStore();
  useVault.reset();
  await deleteAllAccountStores();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const renderWithQuery = (element: ReactElement) =>
  flushSync(() =>
    root.render(createElement(QueryClientProvider, { client: queryClient }, element)),
  );

function urlPath(input: string | URL | Request) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return new URL(raw, "http://localhost").pathname;
}

async function makePngFile(name = "avatar.png"): Promise<File> {
  const canvas = document.createElement("canvas");
  canvas.width = 32;
  canvas.height = 32;
  const ctx = canvas.getContext("2d");
  assert(ctx);
  ctx.fillStyle = "#2563eb";
  ctx.fillRect(0, 0, 32, 32);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  assert(blob);
  return new File([blob], name, { type: "image/png" });
}

async function openExistingTestCloudVault(
  recoveryKey: string,
  bundle: Awaited<ReturnType<typeof setupVault>>["bundle"],
  workspaces: (Workspace & { name: string })[],
) {
  const store = await openAccountStore(bundle.id);
  registerAccount(bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: bundle });
  await store.meta.put({ key: "keyVersion", value: 1 });
  await store.meta.put({ key: "cloudRegistered", value: true });
  await store.meta.put({ key: "workspaces", value: workspaces });
  useVault.reset({
    phase: "locked",
    accountId: bundle.id,
    accountKind: "cloud",
    bundle,
    session: { ...testSession(true), userId: bundle.id },
  });
  await openVault(recoveryKey);
  return { store };
}

function createProfileSyncMock(ws1Id: string, ws2Id: string) {
  const savedProfiles = new Map<string, Record<string, unknown>>();
  let conflictOnceForWs1 = true;
  let failWs2 = false;
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = urlPath(input);
    if (path === "/api/account/display-name" || path === "/api/account/avatar") {
      return Response.json({ ok: true });
    }
    const match = /^\/api\/workspaces\/([^/]+)\/profile$/.exec(path);
    if (match && init?.method === "PUT") {
      const wsId = match[1];
      const body = jsonBody(init);
      if (wsId === ws1Id && conflictOnceForWs1) {
        conflictOnceForWs1 = false;
        return Response.json(
          { error: "PROFILE_CONFLICT", revision: 2, keyVersion: 1 },
          { status: 409 },
        );
      }
      if (wsId === ws2Id && failWs2) {
        return Response.json({ error: "FORBIDDEN" }, { status: 403 });
      }
      savedProfiles.set(wsId, body);
      return Response.json({ ok: true, revision: body.revision, updatedAt: Date.now() });
    }
    return Response.json([]);
  });
  return {
    fetchMock,
    savedProfiles,
    setFailWs2: (next: boolean) => {
      failWs2 = next;
    },
  };
}

function createMembersFetchMock(
  workspaceId: string,
  members: WorkspaceMember[],
  avatarEntry?: { userId: string; avatarId: string; asset: unknown },
) {
  return vi.fn(async (input: string | URL | Request) => {
    const path = urlPath(input);
    if (path === `/api/workspaces/${workspaceId}/members`) return Response.json(members);
    if (
      avatarEntry &&
      path ===
        `/api/workspaces/${workspaceId}/members/${avatarEntry.userId}/avatar/${avatarEntry.avatarId}`
    ) {
      return Response.json(avatarEntry.asset);
    }
    return Response.json([]);
  });
}

it("rejects SVG and oversized files while re-encoding valid PNG avatars safely", async () => {
  await expect(processAvatarFile(new File([], "empty.png"))).rejects.toThrow("空のファイル");
  const svgFile = new File(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], "evil.svg", {
    type: "image/svg+xml",
  });
  await expect(processAvatarFile(svgFile)).rejects.toThrow("PNG・JPEG・WebP・GIF");

  const hugeFile = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "huge.png", {
    type: "image/png",
  });
  await expect(processAvatarFile(hugeFile)).rejects.toThrow("5MB以内");

  const valid = await processAvatarFile(await makePngFile());
  expect(valid.bytes.byteLength).toBeGreaterThan(0);
  expect(valid.bytes.byteLength).toBeLessThanOrEqual(128 * 1024);
  expect(["image/webp", "image/png", "image/jpeg"]).toContain(valid.mimeType);
  expect(validateDecryptedAvatarBytes(valid.bytes)).toBe(valid.mimeType);
  valid.bytes.fill(0);
});

it("rejects unconverted GIFs and oversized decrypted avatars before display", () => {
  const jpeg = new Uint8Array(MAX_AVATAR_BYTES + 1);
  jpeg.set([255, 216, 255]);
  expect(validateDecryptedAvatarBytes(jpeg.subarray(0, MAX_AVATAR_BYTES))).toBe("image/jpeg");
  expect(() => validateDecryptedAvatarBytes(jpeg)).toThrow("サイズ");
  expect(() => validateDecryptedAvatarBytes(new TextEncoder().encode("GIF89a"))).toThrow("形式");
});

it("auto-propagates display name and avatar across multiple shared workspaces with conflict retry, partial failure, offline recovery, key rotation, and lock cleanup", async () => {
  const recoveryKey = generateRecoveryKey();
  const setup = await setupVault(recoveryKey);
  const ws1 = await newWorkspace(setup.bundle, setup.keys, "Team One");
  const ws2 = await newWorkspace(setup.bundle, setup.keys, "Team Two");
  const wsList = [
    { ...ws1, name: "Team One", role: "editor" as const },
    { ...ws2, name: "Team Two", role: "viewer" as const },
  ];
  const mock = createProfileSyncMock(ws1.id, ws2.id);
  vi.stubGlobal("fetch", mock.fetchMock);

  await openExistingTestCloudVault(recoveryKey, setup.bundle, wsList);
  setup.vakBytes.fill(0);

  await updateAccountDisplayName("佐藤 花子");
  const status = await syncWorkspaceProfiles();
  expect(status).toStrictEqual({ state: "synced", syncedCount: 2, totalCount: 2, failedCount: 0 });
  const ws1Body = mock.savedProfiles.get(ws1.id);
  const ws2Body = mock.savedProfiles.get(ws2.id);
  assert(ws1Body);
  assert(ws2Body);
  expect(ws1Body.revision).toBe(3);
  expect(ws2Body.revision).toBe(1);
  expect(JSON.stringify(ws1Body)).not.toContain("佐藤 花子");
  expect(JSON.stringify(ws2Body)).not.toContain("佐藤 花子");

  await updateAccountAvatar(await makePngFile());
  await syncWorkspaceProfiles();
  expect(useVault.getState().accountAvatarUrl).toBeTruthy();
  const ws1WithAvatar = mock.savedProfiles.get(ws1.id);
  const ws2WithAvatar = mock.savedProfiles.get(ws2.id);
  assert(ws1WithAvatar);
  assert(ws2WithAvatar);
  const ws1Avatar = v.parse(attachmentSchema, ws1WithAvatar.avatar);
  const ws2Avatar = v.parse(attachmentSchema, ws2WithAvatar.avatar);
  expect(ws1Avatar.id).not.toBe(ws2Avatar.id);

  mock.setFailWs2(true);
  await removeAccountAvatar();
  const partial = await syncWorkspaceProfiles();
  expect(partial).toStrictEqual({
    state: "partial",
    syncedCount: 1,
    totalCount: 2,
    failedCount: 1,
  });
  expect(useVault.getState().accountAvatarUrl).toBeUndefined();

  mock.setFailWs2(false);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const offline = await syncWorkspaceProfiles();
  expect(offline.state).toBe("offline");

  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const recovered = await syncWorkspaceProfiles();
  expect(recovered).toStrictEqual({
    state: "synced",
    syncedCount: 2,
    totalCount: 2,
    failedCount: 0,
  });

  const rotatedWs1 = await rotateWorkspace(setup.bundle, runtime.keys, ws1);
  await unlockWorkspaces(runtime.keys, setup.bundle, [rotatedWs1]);
  useVault.setState({
    workspaces: [
      { ...rotatedWs1, name: "Team One", role: "editor" },
      { ...ws2, name: "Team Two", role: "viewer" },
    ],
  });
  const afterRotation = await syncWorkspaceProfiles();
  expect(afterRotation.state).toBe("synced");
  expect(mock.savedProfiles.get(ws1.id)?.keyVersion).toBe(2);

  await lockVault(false, false);
  expect(useVault.getState().accountDisplayName).toBeUndefined();
  expect(useVault.getState().accountAvatarUrl).toBeUndefined();
  expect(useVault.getState().profileSyncStatus).toBeUndefined();
});

it("renders decrypted member names, duplicate-name guidance, client-side search, and pre-join visibility notice", async () => {
  const recoveryKey = generateRecoveryKey();
  const setup = await setupVault(recoveryKey);
  const ws = await newWorkspace(setup.bundle, setup.keys, "Design");
  await unlockWorkspaces(setup.keys, setup.bundle, [ws]);

  const memberUserId = crypto.randomUUID();
  const memberAvatarId = crypto.randomUUID();
  const processedAvatar = await processAvatarFile(await makePngFile());
  const memberAvatarAsset = await encryptWorkspaceMemberAvatar(
    setup.keys,
    { workspaceId: ws.id, userId: memberUserId, keyVersion: 1, revision: 1 },
    processedAvatar.bytes,
    memberAvatarId,
  );
  processedAvatar.bytes.fill(0);
  const ownerCipher = await encryptWorkspaceMemberProfile(
    setup.keys,
    { workspaceId: ws.id, userId: setup.bundle.id, keyVersion: 1, revision: 1 },
    { displayName: "山田 太郎" },
  );
  const memberCipher = await encryptWorkspaceMemberProfile(
    setup.keys,
    { workspaceId: ws.id, userId: memberUserId, keyVersion: 1, revision: 1 },
    { displayName: "山田 太郎", avatarId: memberAvatarId, avatarMime: processedAvatar.mimeType },
  );
  expect(
    await decryptWorkspaceMemberProfile(
      setup.keys,
      {
        workspaceId: ws.id,
        userId: memberUserId,
        keyVersion: 1,
        revision: 1,
        ciphertext: memberCipher,
      },
      1,
    ),
  ).toStrictEqual({
    displayName: "山田 太郎",
    avatarId: memberAvatarId,
    avatarMime: processedAvatar.mimeType,
  });

  const wsWithOwnerProfile = {
    ...ws,
    name: "Design",
    ownerProfile: {
      keyVersion: 1,
      revision: 1,
      ciphertext: ownerCipher,
      avatarId: null,
      updatedAt: Date.now(),
    },
  };
  await openExistingTestCloudVault(recoveryKey, setup.bundle, [wsWithOwnerProfile]);

  const members: WorkspaceMember[] = [
    {
      id: crypto.randomUUID(),
      userId: memberUserId,
      role: "viewer",
      profile: {
        keyVersion: 1,
        revision: 1,
        ciphertext: memberCipher,
        avatarId: memberAvatarId,
        updatedAt: Date.now(),
      },
    },
  ];
  vi.stubGlobal(
    "fetch",
    createMembersFetchMock(ws.id, members, {
      userId: memberUserId,
      avatarId: memberAvatarId,
      asset: memberAvatarAsset,
    }),
  );

  renderWithQuery(
    createElement(WorkspaceSharing, {
      workspace: wsWithOwnerProfile,
      owner: true,
      connected: true,
      busy: false,
      perform: vi.fn(async (fn: () => Promise<unknown>) => {
        await fn();
      }),
    }),
  );

  await expect.element(page.getByText("山田 太郎（自分）")).toBeVisible();
  await expect.element(page.getByRole("combobox", { name: "山田 太郎 の権限" })).toBeVisible();
  await expect.element(page.getByText(/同じ表示名のメンバーがいます/)).toBeVisible();

  const search = page.getByLabelText("メンバーを検索");
  await search.fill("所有者");
  await expect.element(page.getByText("山田 太郎（自分）")).toBeVisible();
  await expect
    .element(page.getByRole("combobox", { name: "山田 太郎 の権限" }))
    .not.toBeInTheDocument();

  useVault.setState({ workspaceId: ws.id, workspaces: [wsWithOwnerProfile] });
  renderWithQuery(createElement(WorkspaceMentionDirectory));
  await vi.waitFor(() => {
    const directory = useVault.getState().mentionDirectory;
    expect(directory?.members.get(memberUserId)?.avatarUrl).toMatch(/^blob:/);
    expect(directory?.members.get(setup.bundle.id)?.displayName).toBe("山田 太郎");
  });
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  flushSync(() => {
    window.dispatchEvent(new Event("offline"));
  });
  expect(useVault.getState().mentionDirectory).toBeUndefined();
  online.mockReturnValue(true);
  flushSync(() => {
    window.dispatchEvent(new Event("online"));
  });
  await vi.waitFor(() => expect(useVault.getState().mentionDirectory?.members.size).toBe(2));
  flushSync(() => useVault.setState({ workspaces: [{ ...wsWithOwnerProfile, revoked: true }] }));
  expect(useVault.getState().mentionDirectory).toBeUndefined();

  renderWithQuery(
    createElement(WorkspaceInvitationDialog, {
      invitation: "dummy-code",
      close: vi.fn(),
      devices: vi.fn(),
    }),
  );
  await expect
    .element(
      page.getByText(
        "設定中のアカウント表示名とアバターは、参加先ワークスペースのメンバーに表示されます。",
      ),
    )
    .toBeVisible();
  setup.vakBytes.fill(0);
});
