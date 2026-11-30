import * as v from "valibot";
import {
  accountDisplayNameSchema,
  type Envelope,
  type KeyBundle,
  requireValue,
} from "@veylo/shared";
import { encoder, itemKey, open, seal, type Unlocked } from "./primitives";

const accountDisplayNameAAD = (userId: string) => `veylo:account:1:${userId}:display-name`;

function personalNotesVault(bundle: KeyBundle) {
  return requireValue(bundle.vaults.find((vault) => vault.kind === "notes"));
}

export async function encryptAccountDisplayName(
  bundle: KeyBundle,
  keys: Unlocked,
  displayName: string,
): Promise<Envelope> {
  const normalized = v.parse(accountDisplayNameSchema, displayName);
  const vault = personalNotesVault(bundle);
  return seal(
    itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
    encoder.encode(normalized),
    accountDisplayNameAAD(bundle.id),
  );
}

export async function decryptAccountDisplayName(
  bundle: KeyBundle,
  keys: Unlocked,
  encrypted: Envelope | null | undefined,
): Promise<string | undefined> {
  if (!encrypted) return undefined;
  const vault = personalNotesVault(bundle);
  const versions = [
    vault.keyVersion,
    ...vault.previous.map((entry) => entry.keyVersion).toReversed(),
  ];
  const aad = accountDisplayNameAAD(bundle.id);
  for (let index = 0; index < versions.length; index++) {
    const key =
      keys.get(`${vault.id}:${versions[index]}`) ?? (index === 0 ? keys.get(vault.id) : undefined);
    if (!key) continue;
    try {
      const plaintext = new TextDecoder().decode(await open(key, encrypted, aad));
      return v.parse(accountDisplayNameSchema, plaintext);
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        error.name !== "OperationError" ||
        index === versions.length - 1
      ) {
        throw error;
      }
    }
  }
  throw new Error("アカウント表示名の復号鍵が見つかりません");
}
