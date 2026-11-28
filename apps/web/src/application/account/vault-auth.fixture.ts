import { afterEach, beforeAll, beforeEach, vi } from "vite-plus/test";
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
const beforeEachFixture2 = async () => {
  await deleteAllAccountStores();
  const store = await openAccountStore(initial.bundle.id);
  registerAccount(initial.bundle.id, "local", true);
  useVault.setState(
    { ...useVault.getInitialState(), accountId: initial.bundle.id, hasLocalVault: true },
    true,
  );
  await store.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey);
  passkey.registration
    .mockReset()
    .mockResolvedValue({ id: "registration-response", clientExtensionResults: {} });
  passkey.authentication
    .mockReset()
    .mockResolvedValue({ id: "authentication-response", clientExtensionResults: {} });
};
const afterEachFixture3 = async () => {
  vi.restoreAllMocks();
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.setState(useVault.getInitialState(), true);
  vi.unstubAllGlobals();
};
export function registerFixtureHooks() {
  beforeAll(beforeAllFixture1);
  beforeEach(beforeEachFixture2);
  afterEach(afterEachFixture3);
}
export { passkey };
