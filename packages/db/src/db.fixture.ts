import { afterAll, beforeAll, vi } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";
import { type Mutation, keyBundleSchema } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import { encryptedItem } from "../../../tests/fixtures/encrypted";
import legacy from "../../../tests/fixtures/legacy-backup.json";
import { D1AccountRepository, D1ItemRepository } from "./index";
const beforeAllFixture1 = async () => {
  await commands.d1("init");
};
const afterAllFixture2 = async () => {
  vi.restoreAllMocks();
  await commands.d1("dispose");
};
export const accounts = new D1AccountRepository(d1);
export const items = new D1ItemRepository(d1);
export async function register(history = 0) {
  const bundle = keyBundleSchema.parse({
    ...legacy.bundle,
    id: crypto.randomUUID(),
    vaults: legacy.bundle.vaults.map((v) => ({
      ...v,
      id: crypto.randomUUID(),
      keyVersion: history + 1,
      previous: Array.from({ length: history }, (_, i) => ({
        keyVersion: i + 1,
        master: v.master,
        recovery: v.recovery,
      })),
    })),
  });
  const input = {
    bundle,
    deviceId: crypto.randomUUID(),
    deviceHash: crypto.randomUUID(),
    name: "test browser",
    sessionHash: crypto.randomUUID(),
    expiresAt: Date.now() + 600000,
    credential: {
      id: crypto.randomUUID(),
      publicKey: "AAAA",
      counter: 0,
      transports: ["internal"],
    },
  };
  await accounts.register(input);
  return input;
}
export function mutation(
  vaultId: string,
  id: string = crypto.randomUUID(),
  baseVersion = 0,
): Mutation {
  const item = encryptedItem({ id, vaultId });
  return { id: item.revisionId, baseVersion, item };
}
export function registerFixtureHooks() {
  beforeAll(beforeAllFixture1);
  afterAll(afterAllFixture2);
}
