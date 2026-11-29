import * as v from "valibot";
import {
  type PasskeySignalResult,
  signalPasskeyUserDetails,
} from "@/application/account/passkeys.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import { decryptAccountDisplayName, encryptAccountDisplayName, type Unlocked } from "@veylo/crypto";
import {
  accountDisplayNameSchema,
  type Envelope,
  envelopeSchema,
  type KeyBundle,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

const set = useVault.setState;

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

export async function updateCloudAccountDisplayName(
  runtime: VaultRuntime,
  actions: VaultActions,
  displayName: string,
): Promise<PasskeySignalResult> {
  const normalized = v.parse(accountDisplayNameSchema, displayName);
  await actions.requireKeyChangeCloud();
  const store = runtime.requireStore();
  const epoch = runtime.lockGeneration;
  const { bundle, session } = useVault.getState();
  if (!bundle || !session?.approved || session.userId !== bundle.id) {
    throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
  }
  const encrypted = await encryptAccountDisplayName(bundle, runtime.keys, normalized);
  actions.assertNotLocked(epoch);
  await api.v1.account.displayName.update({ encryptedDisplayName: encrypted });
  actions.assertNotLocked(epoch);
  await store.meta.put({ key: "encryptedDisplayName", value: encrypted });
  const latestSession = useVault.getState().session;
  set({
    accountDisplayName: normalized,
    ...(latestSession?.userId === bundle.id
      ? { session: { ...latestSession, encryptedDisplayName: encrypted } }
      : {}),
  });
  return signalPasskeyUserDetails({
    rpId: latestSession?.rpId ?? session.rpId,
    userId: bundle.id,
    displayName: normalized,
  });
}

export function normalizeRegisterDisplayName(mode: "register" | "login", displayName?: string) {
  return mode === "register" && displayName !== undefined
    ? v.parse(accountDisplayNameSchema, displayName)
    : undefined;
}

export async function persistRegisteredDisplayName(
  store: LocalStore,
  encryptedDisplayName?: Envelope,
) {
  if (encryptedDisplayName) {
    await store.meta.put({ key: "encryptedDisplayName", value: encryptedDisplayName });
  }
}
