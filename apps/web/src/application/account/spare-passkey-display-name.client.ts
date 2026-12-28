import {
  type ActiveVaultGuard,
  assertActiveApprovedCloudVault,
  cacheDisplayNameSafely,
  captureActiveGuard,
  isActiveApprovedCloudVault,
  makeVaultGuard,
  readStoredDisplayName,
  commitProfileDisplayNameState,
  sameDisplayNameEnvelope,
  schedulePasskeyDisplayNameSignal,
  tryDecryptDisplayName,
} from "@/application/account/account-display-name.client";
import {
  type PasskeyKey,
  registerSpare,
  withSessionChange,
} from "@/application/account/passkeys.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api, isApiErrorCode } from "@veylo/api-client";
import { decryptAccountDisplayName } from "@veylo/crypto";
import { type Envelope, type KeyBundle, type Session } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

type Dependencies = {
  transition: Pick<VaultTransitions, "assertNotLocked">;
};

type PostSpareParams = {
  runtime: VaultRuntime;
  store: LocalStore;
  bundle: KeyBundle;
  usedEnvelope: Envelope | null;
};

async function decryptStrictDisplayName(
  bundle: KeyBundle,
  runtime: VaultRuntime,
  envelope: Envelope,
): Promise<string | undefined> {
  try {
    return await decryptAccountDisplayName(bundle, runtime.keys, envelope);
  } catch {
    throw new Error("アカウント表示名の復号に失敗しました。最新の状態でやり直してください");
  }
}

async function fetchApprovedSessionForSpare(
  guard: ActiveVaultGuard,
  actions: Dependencies,
): Promise<Session> {
  assertActiveApprovedCloudVault(guard, actions);
  const latestSession = await api.v1.me();
  assertActiveApprovedCloudVault(guard, actions);
  if (!latestSession.approved || latestSession.userId !== guard.bundleId) {
    throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
  }
  return latestSession;
}

function maybeSignalChangedSpareName(params: {
  guard: ActiveVaultGuard;
  rpId: string | undefined;
  previousEnvelope: Envelope | null | undefined;
  serverEnvelope: Envelope | null;
  decrypted: string | undefined;
}) {
  const { guard, rpId, previousEnvelope, serverEnvelope, decrypted } = params;
  if (!serverEnvelope || !decrypted || sameDisplayNameEnvelope(previousEnvelope, serverEnvelope)) {
    return;
  }
  schedulePasskeyDisplayNameSignal(guard, {
    rpId,
    userId: guard.bundleId,
    displayName: decrypted,
    envelope: serverEnvelope,
  });
}

async function resolveDisplayNameForSparePasskey(params: {
  runtime: VaultRuntime;
  actions: Dependencies;
  store: LocalStore;
  bundle: KeyBundle;
  lockEpoch: number;
}): Promise<{ displayName: string | undefined; encryptedDisplayName: Envelope | null }> {
  const { runtime, actions, store, bundle, lockEpoch } = params;
  const guard = makeVaultGuard(runtime, store, bundle.id, lockEpoch);
  const latestSession = await fetchApprovedSessionForSpare(guard, actions);
  const serverEnvelope = latestSession.encryptedDisplayName ?? null;
  if (serverEnvelope) {
    await cacheDisplayNameSafely(store, serverEnvelope);
    assertActiveApprovedCloudVault(guard, actions);
  }
  const envelope = serverEnvelope ?? (await readStoredDisplayName(store));
  if (!envelope) return { displayName: undefined, encryptedDisplayName: serverEnvelope };
  const decrypted = await decryptStrictDisplayName(bundle, runtime, envelope);
  assertActiveApprovedCloudVault(guard, actions);
  const previousEnvelope = useVault.getState().session?.encryptedDisplayName;
  const { session: currentSession } = commitProfileDisplayNameState({
    bundle,
    envelope,
    displayName: decrypted,
  });
  maybeSignalChangedSpareName({
    guard,
    rpId: currentSession?.rpId ?? latestSession.rpId,
    previousEnvelope,
    serverEnvelope,
    decrypted,
  });
  return { displayName: decrypted, encryptedDisplayName: serverEnvelope };
}

async function fetchLatestSessionSafely(): Promise<Session | undefined> {
  try {
    return await api.v1.me();
  } catch {
    return undefined;
  }
}

async function fetchChangedEnvelope(
  bundleId: string,
  usedEnvelope: Envelope | null,
): Promise<Envelope | undefined> {
  const latest = await fetchLatestSessionSafely();
  if (!latest?.approved || latest.userId !== bundleId || !latest.encryptedDisplayName) return;
  return sameDisplayNameEnvelope(usedEnvelope, latest.encryptedDisplayName)
    ? undefined
    : latest.encryptedDisplayName;
}

async function applyPostSpareDisplayName(
  params: PostSpareParams & { guard: ActiveVaultGuard },
  nextEnvelope: Envelope,
  decrypted: string,
): Promise<Session | null> {
  const current = useVault.getState().session;
  if (!current) return null;
  if (
    sameDisplayNameEnvelope(current.encryptedDisplayName, nextEnvelope) &&
    useVault.getState().accountDisplayName === decrypted
  ) {
    return current;
  }
  await cacheDisplayNameSafely(params.store, nextEnvelope);
  if (!isActiveApprovedCloudVault(params.guard)) return null;
  const { session: updated } = commitProfileDisplayNameState({
    bundle: params.bundle,
    envelope: nextEnvelope,
    displayName: decrypted,
  });
  return updated ?? current;
}

async function resolvePostSpareSignal(params: PostSpareParams & { guard: ActiveVaultGuard }) {
  const { runtime, bundle, usedEnvelope, guard } = params;
  if (!isActiveApprovedCloudVault(guard)) return null;
  const nextEnvelope = await fetchChangedEnvelope(bundle.id, usedEnvelope);
  if (!nextEnvelope || !isActiveApprovedCloudVault(guard)) return null;
  const decrypted = await tryDecryptDisplayName(bundle, runtime.keys, nextEnvelope);
  if (!decrypted || !isActiveApprovedCloudVault(guard)) return null;
  const current = await applyPostSpareDisplayName(params, nextEnvelope, decrypted);
  return current
    ? { rpId: current.rpId, userId: bundle.id, displayName: decrypted, envelope: nextEnvelope }
    : null;
}

export async function reconcilePostSpareDisplayName(params: PostSpareParams): Promise<void> {
  const active = captureActiveGuard(params.runtime, params.store, params.bundle.id);
  if (!active) return;
  const pending = await withSessionChange(() =>
    resolvePostSpareSignal({ ...params, guard: active.guard }),
  );
  if (pending) schedulePasskeyDisplayNameSignal(active.guard, pending);
}

function isDisplayNameConflict(error: unknown): boolean {
  return isApiErrorCode(error, "DISPLAY_NAME_CONFLICT", 409);
}

export async function registerSpareWithFreshDisplayName(params: {
  runtime: VaultRuntime;
  actions: Dependencies;
  store: LocalStore;
  bundle: KeyBundle;
  lockEpoch: number;
  passkeyName?: string;
  prepareUnlock?: (key: PasskeyKey) => Promise<{ bundle: KeyBundle; baseVersion: number }>;
}) {
  const { runtime, actions, store, bundle, lockEpoch, passkeyName, prepareUnlock } = params;
  for (let attempt = 0; attempt < 2; attempt++) {
    const resolved = await resolveDisplayNameForSparePasskey({
      runtime,
      actions,
      store,
      bundle,
      lockEpoch,
    });
    try {
      const result = await registerSpare({
        passkeyName,
        displayName: resolved.displayName,
        expectedUserId: bundle.id,
        expectedEncryptedDisplayName: resolved.encryptedDisplayName,
        prepareUnlock,
      });
      return { result, usedEnvelope: resolved.encryptedDisplayName };
    } catch (error) {
      if (!isDisplayNameConflict(error) || attempt === 1) throw error;
    }
  }
}
