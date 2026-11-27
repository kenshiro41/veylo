import * as v from "valibot";
import { signalPasskeyUserDetails } from "@/application/account/passkeys.client";
import { useVault } from "@/application/vault-state.client";
import { decryptAccountDisplayName, type Unlocked } from "@veylo/crypto";
import { type Envelope, envelopeSchema, type KeyBundle } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

async function readStoredDisplayName(store: LocalStore): Promise<Envelope | undefined> {
  const parsed = v.safeParse(
    v.optional(envelopeSchema),
    (await store.meta.get("encryptedDisplayName"))?.value,
  );
  return parsed.success ? parsed.output : undefined;
}

export async function resolveAccountDisplayName(
  store: LocalStore,
  bundle: KeyBundle,
  opened: Unlocked,
): Promise<string | undefined> {
  const currentSession = useVault.getState().session;
  const sessionEnvelope =
    currentSession?.userId === bundle.id ? currentSession.encryptedDisplayName : undefined;
  if (sessionEnvelope) {
    await store.meta.put({ key: "encryptedDisplayName", value: sessionEnvelope });
  }
  const stored = sessionEnvelope ?? (await readStoredDisplayName(store));
  if (!stored) return undefined;
  try {
    return await decryptAccountDisplayName(bundle, opened, stored);
  } catch {
    return undefined;
  }
}

export function syncActivePasskeyDisplayName(
  bundleId: string,
  accountDisplayName: string | undefined,
): void {
  const currentSession = useVault.getState().session;
  if (!accountDisplayName || !currentSession?.approved || currentSession.userId !== bundleId)
    return;
  signalPasskeyUserDetails({
    rpId: currentSession.rpId,
    userId: bundleId,
    displayName: accountDisplayName,
  }).catch(() => {});
}
