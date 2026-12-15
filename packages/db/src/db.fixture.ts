import * as v from "valibot";
import { afterAll, beforeAll, vi } from "vite-plus/test";
import { type KeyBundle, type Mutation, keyBundleSchema } from "@veylo/shared";
import { d1, disposeD1, initD1 } from "../../../tests/fixtures/d1";
import { encryptedItem } from "../../../tests/fixtures/encrypted";
import legacy from "../../../tests/fixtures/legacy-backup.json";
import { D1AccountRepository, D1ItemRepository } from "./index";
const beforeAllFixture1 = async () => {
  await initD1();
};
const afterAllFixture2 = async () => {
  vi.restoreAllMocks();
  await disposeD1();
};
export const accounts = new D1AccountRepository(d1);
export const items = new D1ItemRepository(d1);
export async function register(history = 0) {
  const bundle = v.parse(keyBundleSchema, {
    ...legacy.bundle,
    id: crypto.randomUUID(),
    vaults: legacy.bundle.vaults.map((vault) => ({
      ...vault,
      id: crypto.randomUUID(),
      keyVersion: history + 1,
      previous: Array.from({ length: history }, (_, i) => ({
        keyVersion: i + 1,
        master: vault.master,
        recovery: vault.recovery,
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
export function workspaceJoin(
  bundle: KeyBundle,
  keyVersion = 1,
  membershipId: string = crypto.randomUUID(),
) {
  const [vault] = bundle.vaults;
  return {
    membershipId,
    keyVersion,
    access: {
      vaultId: vault.id,
      keyVersion: vault.keyVersion,
      wrappedKey: vault.master,
      membershipId,
    },
  };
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

export function rotation(user: Awaited<ReturnType<typeof register>>) {
  return {
    userId: user.bundle.id,
    deviceId: user.deviceId,
    nextId: crypto.randomUUID(),
    credential: user.credential,
    newCounter: 0,
    enroll: true,
    keys: { signPublicKey: "sign", encryptPublicKey: "encrypt", keyFingerprint: "fingerprint" },
  };
}
