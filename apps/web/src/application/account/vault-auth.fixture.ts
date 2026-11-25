import { afterEach, beforeAll, beforeEach, vi } from "vite-plus/test";
import { setup } from "@veylo/crypto";
import { db, lockVault, openVault, useVault } from "@/application/vault.client";
import { passkey } from "@/application/account/passkey-mock";
export const password = "authentication test master password";
export let initial: Awaited<ReturnType<typeof setup>>;
const beforeAllFixture1 = async () => {
  initial = await setup(password);
};
const beforeEachFixture2 = async () => {
  await db.open();
  useVault.setState(useVault.getInitialState(), true);
  await db.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey, true);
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
  await db.delete();
  useVault.setState(useVault.getInitialState(), true);
  vi.unstubAllGlobals();
};
export function registerFixtureHooks() {
  beforeAll(beforeAllFixture1);
  beforeEach(beforeEachFixture2);
  afterEach(afterEachFixture3);
}
export { passkey };
