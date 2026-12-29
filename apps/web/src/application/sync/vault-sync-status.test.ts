import { afterEach, expect, it, vi } from "vite-plus/test";
import { useVault } from "@/application/vault-state.client";
import {
  syncFingerprint,
  workspaceFingerprint,
  type Workspace,
  type SyncStatus,
} from "@veylo/shared";
import { LocalStore } from "@veylo/storage";
import { encryptedItem } from "../../../../../tests/fixtures/encrypted";
import { deleteOwnedTestStore } from "../../../../../tests/fixtures/storage";
import { session, setupStatus } from "./vault-sync-status.fixture";

const workspace = { id: crypto.randomUUID(), ownerId: crypto.randomUUID(), metadata: null };
let store: LocalStore;
afterEach(async () => {
  vi.restoreAllMocks();
  useVault.reset();
  await deleteOwnedTestStore(store);
});

function setup(cached: Workspace[] = []) {
  const subject = setupStatus(cached);
  store = new LocalStore(crypto.randomUUID());
  subject.runtime.store = store;
  return subject;
}

async function report(list: Workspace[]): Promise<SyncStatus> {
  return {
    type: "status",
    selective: true,
    cursor: 1,
    keys: await syncFingerprint([0, undefined]),
    workspaces: await workspaceFingerprint(list),
    workspaceList: list,
  };
}

it("rejects a workspace list that does not match the advertised fingerprint", async () => {
  const { status, background } = setup();
  const remote = await report([]);
  await expect(
    status.syncStatus({ ...remote, workspaceList: [workspace] }, workspace.id),
  ).rejects.toThrow("ワークスペースの同期応答が一致しません");
  expect(background).not.toHaveBeenCalled();
});

it("compares grant-required metadata without device-local access or pending fields", async () => {
  const metadata = { ...workspace, grantRequired: true };
  const { status, background } = setup([
    {
      ...metadata,
      grantDeviceId: session.deviceId,
      keyPending: false,
      access: { vaultId: workspace.id, keyVersion: 1, wrappedKey: encryptedItem().wrappedKey },
    },
  ]);
  await status.syncStatus(await report([metadata]), workspace.id);
  expect(background).toHaveBeenCalledWith({
    work: { keys: false, workspaces: false, pull: true, page: false, workspaceList: [metadata] },
  });
});

it.for(["generation", "accountGeneration"] as const)(
  "ignores status when %s changes during local reads",
  async (field) => {
    const { runtime, status, background } = setup();
    const pending = status.syncStatus(await report([workspace]), workspace.id);
    runtime[field]++;
    await pending;
    expect(background).not.toHaveBeenCalled();
  },
);

it("publishes active work, unverified updates, missing keys and unsaved edits in priority order", async () => {
  const { status } = setup();
  const publish = async (busy = false) => {
    await status.publishSyncResult(0, session, 0, () => busy);
    return useVault.getState().syncStatus;
  };
  useVault.setState({
    unsaved: 1,
    workspaces: [{ ...workspace, name: "Pending", keyPending: true }],
  });
  const key = "unverified-navigation:" + workspace.id;
  await store.meta.put({ key, value: 1 });
  expect(await publish(true)).toBe("同期しています…");
  expect(await publish()).toBe("未認証の更新があります。所有者に確認してください");
  await store.meta.delete(key);
  expect(await publish()).toBe("共有鍵の受領待ち");
  useVault.setState({ workspaces: [] });
  expect(await publish()).toBe("同期未完了");
  useVault.setState({ unsaved: 0 });
  expect(await publish()).toBe("同期済み");
});
