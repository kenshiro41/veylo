import * as v from "valibot";
import { generateRecoveryKey, setupVault } from "../../packages/crypto/src/index";
import { aes, random, seal } from "../../packages/crypto/src/primitives";
import { recoveryWrappingKey, wrapAAD } from "../../packages/crypto/src/vault-helpers";
import { keyBundleSchema, requireValue } from "../../packages/shared/src/index";

export async function fullLegacyVault() {
  const recoveryKey = generateRecoveryKey();
  const { bundle, vakBytes } = await setupVault(recoveryKey);
  const [vault] = bundle.vaults;
  const identity = { bundleId: bundle.id, vaultId: vault.id };
  const master = await aes(vakBytes);
  const recovery = await recoveryWrappingKey(recoveryKey);
  const previous = [];
  for (let keyVersion = 2; keyVersion <= 101; keyVersion++) {
    const raw = random();
    try {
      previous.push({
        keyVersion,
        master: await seal(master, raw, wrapAAD(identity, keyVersion, "master")),
        recovery: await seal(recovery, raw, wrapAAD(identity, keyVersion, "recovery")),
      });
    } finally {
      raw.fill(0);
    }
  }
  const old = v.parse(keyBundleSchema, {
    ...bundle,
    vaults: [{ ...vault, ...requireValue(previous.pop()), previous: [vault, ...previous] }],
  });
  return { recoveryKey, vault, bundle: old, vakBytes };
}
