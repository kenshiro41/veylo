import { expect, it, vi } from "vite-plus/test";
import { commitDeviceIdentity } from "@/application/devices/device-identity.client";
import { createItem } from "@veylo/core";
import { encryptItem, generateDeviceKeyPair, newWorkspace, unlockWorkspaces } from "@veylo/crypto";
import { requireValue, type Workspace } from "@veylo/shared";
import { routeFetch } from "../../../../../tests/fixtures/http";
import { buildSignedRotationFixture } from "../../../../../tests/fixtures/workspace-rotation";
import { currentDb, initial, registerFixtureHooks } from "../../../../../tests/vault.fixture";
import { claimPendingWorkspaceGrants } from "./workspace-grant-claim.client";
import { listHeldWorkspaceDrafts } from "./workspace-held-drafts.client";
import { assertAuthorizedRoster } from "./workspace-rotation-roster.client";
import type { VerifiedWorkspaceCheckpoint } from "./workspace-trust.client";

registerFixtureHooks();

it("retries a failed grant on refresh but never reclaims a revoked membership", async () => {
  const store = currentDb();
  const deviceId = crypto.randomUUID();
  await commitDeviceIdentity(store, await generateDeviceKeyPair(deviceId));
  const workspace: Workspace = {
    ...(await newWorkspace(initial.bundle, initial.keys, "Shared")),
    access: undefined,
    grantRequired: true,
    membershipId: crypto.randomUUID(),
  };
  const claim = vi.fn(() => Response.json({}, { status: 403 }));
  vi.stubGlobal(
    "fetch",
    routeFetch({
      ["/api/workspaces/" + workspace.id + "/grant/options"]: () =>
        Response.json({ challenge: "wg", deviceId }),
      ["/api/workspaces/" + workspace.id + "/grant"]: claim,
    }),
  );
  const verified = new Map<string, VerifiedWorkspaceCheckpoint>();
  const refresh = (cached: Workspace[]) =>
    claimPendingWorkspaceGrants({
      store,
      bundle: initial.bundle,
      keys: initial.keys,
      sessionDeviceId: deviceId,
      list: [workspace],
      cached,
      verified,
      isCurrent: () => true,
    });
  const pending = await refresh([]);
  expect(pending).toStrictEqual([{ ...workspace, keyPending: true }]);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(await refresh(pending)).toStrictEqual(pending);
  expect(claim).toHaveBeenCalledTimes(2);
  expect(await refresh([{ ...workspace, revoked: true }])).toStrictEqual(pending);
  expect(claim).toHaveBeenCalledTimes(2);
  expect(verified.size).toBe(0);
});

it("holds only drafts originating below the join version until membership is revoked", async () => {
  const store = currentDb();
  const { keys, bundle } = initial;
  const created = await newWorkspace(bundle, keys, "Shared");
  await unlockWorkspaces(keys, bundle, [created]);
  const workspace: Workspace = {
    ...created,
    ownerId: crypto.randomUUID(),
    role: "editor",
    membershipId: crypto.randomUUID(),
    keyVersion: 2,
    joinedKeyVersion: 2,
  };
  const list = () => listHeldWorkspaceDrafts({ store, keys, bundle });
  const key = requireValue(keys.get(created.id));
  const old = createItem();
  const current = createItem();
  await store.save(await encryptItem(key, created.id, 2, old.id, old));
  await store.save(await encryptItem(key, created.id, 2, current.id, current));
  await store.meta.put({ key: "workspaces", value: [workspace] });
  expect(await list()).toStrictEqual([]);
  const revision = requireValue(await store.items.get(old.id)).item.revisionId;
  await store.revisions.update(revision, { draftKeyVersion: 1 });
  expect(await list()).toMatchObject([
    { draftCount: 1, pages: [{ id: old.id }], canPublish: true },
  ]);
  await store.meta.put({ key: "workspaces", value: [{ ...workspace, revoked: true }] });
  expect(await list()).toMatchObject([{ draftCount: 2, canPublish: false }]);
});

it("requires the exact approved membership removal and excludes revoked recipients", async () => {
  const { nextWorkspace, checkpoint, membershipId, recipient, currentKeyBytes } =
    await buildSignedRotationFixture();
  currentKeyBytes.fill(0);
  const workspace = { ...nextWorkspace, grantRequired: true };
  const empty = { members: [], recipients: [] };
  const removal = { removedIds: [membershipId], pendingDeviceIds: [] };
  await expect(
    assertAuthorizedRoster(checkpoint, workspace, empty, removal),
  ).resolves.toBeUndefined();
  await expect(
    assertAuthorizedRoster(checkpoint, workspace, empty, { removedIds: [], pendingDeviceIds: [] }),
  ).rejects.toThrow("参加資格と一致しません");
  await expect(
    assertAuthorizedRoster(checkpoint, workspace, { ...empty, recipients: [recipient] }, removal),
  ).rejects.toThrow("失効対象");
  await expect(
    assertAuthorizedRoster(
      checkpoint,
      workspace,
      { members: checkpoint.members, recipients: [] },
      { removedIds: [], pendingDeviceIds: [] },
    ),
  ).rejects.toThrow("配布先の変更");
});
