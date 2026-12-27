import { expect, it, vi } from "vite-plus/test";
import { registerFixtureHooks } from "@/application/account/vault-auth.fixture";
import { openAccountStore } from "@/application/vault.client";
import {
  generateRecoveryKey,
  workspaceCheckpointDigest,
  sealOwnerWorkspaceRecovery,
  openOwnerWorkspaceRecovery,
  rotateVaultWithNewAccessKey,
} from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import { buildSignedRotationFixture } from "../../../../../tests/fixtures/workspace-rotation";
import { prepareOwnerRewraps } from "./workspace-recovery.client";

registerFixtureHooks({ seedVault: false });
it("requires a locally confirmed checkpoint before replacing an owner's recovery wrap", async () => {
  const f = await buildSignedRotationFixture();
  const { bundle, recoveryKey } = f.owner;
  const { checkpoint } = f;
  const store = await openAccountStore(bundle.id);
  const confirmedDigest = await workspaceCheckpointDigest(checkpoint);
  const wrappedKey = await sealOwnerWorkspaceRecovery(
    { bundle, recoveryKey, checkpoint, confirmedDigest },
    f.currentKeyBytes,
  );
  f.currentKeyBytes.fill(0);
  const wrap = {
    workspaceId: checkpoint.workspaceId,
    keyVersion: checkpoint.keyVersion,
    recoveryVersion: 1,
    checkpointDigest: confirmedDigest,
    wrappedKey,
  };
  const keys = { recoveryKey, nextRecoveryKey: generateRecoveryKey() };
  const next = await rotateVaultWithNewAccessKey(bundle, bundle.vaults[0].id, keys);
  next.vakBytes.fill(0);
  await store.meta.put({ key: "bundle", value: bundle });
  vi.stubGlobal("fetch", async () => Response.json([wrap]));
  const replace = () => prepareOwnerRewraps(store, next.bundle, keys);
  await expect(replace()).rejects.toThrow();
  await store.meta.put({
    key: "workspace-checkpoint:" + checkpoint.workspaceId,
    value: checkpoint,
  });
  wrap.recoveryVersion = 2;
  await expect(replace()).rejects.toThrow("共有鍵の確認情報が一致しません");
  wrap.recoveryVersion = 1;
  const [replacement] = requireValue(await replace());
  expect(replacement.recoveryVersion).toBe(2);
  const restored = await openOwnerWorkspaceRecovery(
    { bundle: next.bundle, recoveryKey: keys.nextRecoveryKey, checkpoint, confirmedDigest },
    replacement.wrappedKey,
    async () => f.nextWorkspace.history,
  );
  expect(restored.has(checkpoint.workspaceId)).toBe(true);
});
