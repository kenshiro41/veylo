import { beforeAll } from "vite-plus/test";
import { generateRecoveryKey, setupVault } from "./index";

export let initial: Awaited<ReturnType<typeof setupVault>>;
export const legacyRecoveryKey = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";

const beforeAllFixture1 = async () => {
  initial = await setupVault(generateRecoveryKey());
};
export function registerFixtureHooks() {
  beforeAll(beforeAllFixture1);
}
