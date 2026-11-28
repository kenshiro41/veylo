import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vite-plus/test";
import { passkey } from "@/application/account/passkey-mock";
import {
  activeStore,
  closeAccountStore,
  lockVault,
  openAccountStore,
  openVault,
  useVault,
} from "@/application/vault.client";
import { generateRecoveryKey, setupVault } from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import { deleteAllAccountStores, registerAccount } from "@veylo/storage";
export let initial: Awaited<ReturnType<typeof setupVault>>;
export const currentDb = () => requireValue(activeStore());
const beforeAllFixture1 = async () => {
  initial = await setupVault(generateRecoveryKey());
  initial.vakBytes.fill(0);
};
const openFixtureVault = async () => {
  const store = await openAccountStore(initial.bundle.id);
  registerAccount(initial.bundle.id, "local", true);
  useVault.reset({ accountId: initial.bundle.id, hasLocalVault: true });
  await store.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey);
};
const resetPasskeyMocks = () => {
  passkey.registration
    .mockReset()
    .mockResolvedValue({ id: "registration-response", clientExtensionResults: {} });
  passkey.authentication
    .mockReset()
    .mockResolvedValue({ id: "authentication-response", clientExtensionResults: {} });
};
const afterEachFixture3 = async () => {
  vi.restoreAllMocks();
  try {
    await lockVault();
  } finally {
    closeAccountStore();
    try {
      await deleteAllAccountStores();
    } finally {
      useVault.reset();
      vi.unstubAllGlobals();
    }
  }
};
export function registerFixtureHooks(options: { seedVault: boolean } = { seedVault: true }) {
  if (options.seedVault) {
    beforeAll(beforeAllFixture1);
    afterAll(() => initial.keys.clear());
  }
  beforeEach(async () => {
    await deleteAllAccountStores();
    if (options.seedVault) await openFixtureVault();
    else useVault.reset({ phase: "setup" });
    resetPasskeyMocks();
  });
  afterEach(afterEachFixture3);
}
export { passkey };
