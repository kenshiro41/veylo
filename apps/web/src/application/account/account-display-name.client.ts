import * as v from "valibot";
import {
  resolveAccountAvatar,
  sameAvatarEnvelope,
} from "@/application/account/account-avatar.client";
import {
  type PasskeySignalResult,
  signalPasskeyUserDetails,
  withSessionChange,
} from "@/application/account/passkeys.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import {
  type ActiveVaultGuard,
  assertActiveApprovedCloudVault,
  captureActiveGuard,
  isActiveApprovedCloudVault,
  makeVaultGuard,
} from "@/application/account/vault-guard.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
export {
  type ActiveVaultGuard,
  assertActiveApprovedCloudVault,
  captureActiveGuard,
  isActiveApprovedCloudVault,
  makeVaultGuard,
};
import { api } from "@veylo/api-client";
import { decryptAccountDisplayName, encryptAccountDisplayName, type Unlocked } from "@veylo/crypto";
import {
  PQ_REVIEW,
  accountDisplayNameEnvelopeSchema,
  accountDisplayNameSchema,
  type Envelope,
  type KeyBundle,
  type Session,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

type Dependencies = {
  keys: Pick<VaultAccountKeys, "requireKeyChangeCloud">;
  transition: Pick<VaultTransitions, "assertNotLocked">;
};

const set = useVault.setState;

export type PendingPasskeySignal = {
  rpId: string | undefined;
  userId: string;
  displayName: string;
  envelope: Envelope;
};

type ResolvedCache = { bundleId: string; keyVersion: number; iv: string; data: string };

let lastResolved: ResolvedCache | null = null;

export function sameDisplayNameEnvelope(
  a: Envelope | null | undefined,
  b: Envelope | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.iv === b.iv && a.data === b.data;
}

function notesKeyVersion(bundle: KeyBundle): number {
  return bundle.vaults.find((vault) => vault.kind === "notes")?.keyVersion ?? 1;
}

function isCachedDisplayName(bundle: KeyBundle, envelope: Envelope): boolean {
  return (
    lastResolved !== null &&
    lastResolved.bundleId === bundle.id &&
    lastResolved.keyVersion === notesKeyVersion(bundle) &&
    lastResolved.iv === envelope.iv &&
    lastResolved.data === envelope.data &&
    useVault.getState().accountDisplayName !== undefined
  );
}

function rememberResolvedDisplayName(bundle: KeyBundle, envelope: Envelope): void {
  lastResolved = {
    bundleId: bundle.id,
    keyVersion: notesKeyVersion(bundle),
    iv: envelope.iv,
    data: envelope.data,
  };
}

export async function readStoredDisplayName(store: LocalStore): Promise<Envelope | undefined> {
  try {
    const parsed = v.safeParse(
      v.optional(accountDisplayNameEnvelopeSchema),
      (await store.meta.get("encryptedDisplayName"))?.value,
    );
    return parsed.success ? parsed.output : undefined;
  } catch {
    return undefined;
  }
}

export async function cacheDisplayNameSafely(store: LocalStore, envelope: Envelope): Promise<void> {
  try {
    await store.meta.put({ key: "encryptedDisplayName", value: envelope });
  } catch {
    // Caching the optional encrypted profile must not break unlock, refresh, or sync.
  }
}

export async function tryDecryptDisplayName(
  bundle: KeyBundle,
  keys: Unlocked,
  envelope: Envelope,
): Promise<string | undefined> {
  try {
    return await decryptAccountDisplayName(bundle, keys, envelope);
  } catch {
    return undefined;
  }
}

export function schedulePasskeyDisplayNameSignal(
  guard: ActiveVaultGuard,
  pending: PendingPasskeySignal,
): void {
  queueMicrotask(() => {
    if (!isActiveApprovedCloudVault(guard)) return;
    if (
      !sameDisplayNameEnvelope(useVault.getState().session?.encryptedDisplayName, pending.envelope)
    ) {
      return;
    }
    signalPasskeyUserDetails(pending).catch(() => {});
  });
}

export function syncActivePasskeyDisplayName(
  bundleId: string,
  accountDisplayName: string | undefined,
): void {
  const currentSession = useVault.getState().session;
  if (!accountDisplayName || !currentSession?.approved || currentSession.userId !== bundleId) {
    return;
  }
  signalPasskeyUserDetails({
    rpId: currentSession.rpId,
    userId: bundleId,
    displayName: accountDisplayName,
  }).catch(() => {});
}

export async function resolveAccountDisplayName(
  store: LocalStore,
  bundle: KeyBundle,
  opened: Unlocked,
): Promise<string | undefined> {
  const currentSession = useVault.getState().session;
  const sessionEnvelope =
    currentSession?.userId === bundle.id ? currentSession.encryptedDisplayName : undefined;
  const stored = await readStoredDisplayName(store);
  if (sessionEnvelope && !sameDisplayNameEnvelope(stored, sessionEnvelope)) {
    await cacheDisplayNameSafely(store, sessionEnvelope);
  }
  const target = sessionEnvelope ?? stored;
  if (!target) {
    lastResolved = null;
    return undefined;
  }
  const decrypted = await tryDecryptDisplayName(bundle, opened, target);
  if (decrypted !== undefined) rememberResolvedDisplayName(bundle, target);
  return decrypted;
}

export function commitProfileDisplayNameState(params: {
  bundle: KeyBundle;
  envelope: Envelope | null;
  displayName: string | undefined;
}): { changedName: boolean; session: Session | null } {
  const { bundle, envelope, displayName } = params;
  if (envelope && displayName !== undefined) rememberResolvedDisplayName(bundle, envelope);
  const { accountDisplayName, session } = useVault.getState();
  const changedName = accountDisplayName !== displayName;
  const sessionMatches = session?.userId === bundle.id;
  const sessionNeedsEnvelope =
    sessionMatches && !sameDisplayNameEnvelope(session.encryptedDisplayName, envelope);
  if (changedName || sessionNeedsEnvelope) {
    set({
      ...(changedName ? { accountDisplayName: displayName } : {}),
      ...(sessionNeedsEnvelope ? { session: { ...session, encryptedDisplayName: envelope } } : {}),
    });
  }
  return { changedName, session: useVault.getState().session };
}

function resolveSessionEnvelope(runtime: VaultRuntime, store: LocalStore, session: Session) {
  if (!session.approved || !session.encryptedDisplayName) return;
  const active = captureActiveGuard(runtime, store, session.userId);
  return active ? { ...active, envelope: session.encryptedDisplayName } : undefined;
}

async function syncSessionAvatarIfChanged(
  runtime: VaultRuntime,
  store: LocalStore,
  session: Session,
  previousSession?: Session | null,
) {
  if (!session.approved) return;
  if (sameAvatarEnvelope(previousSession?.encryptedAvatar, session.encryptedAvatar)) return;
  const active = captureActiveGuard(runtime, store, session.userId);
  if (active) await resolveAccountAvatar(runtime, store, active.bundle, runtime.keys);
}

export async function reconcileSessionDisplayName(
  runtime: VaultRuntime,
  store: LocalStore,
  session: Session,
  previousSession?: Session | null,
): Promise<void> {
  await syncSessionAvatarIfChanged(runtime, store, session, previousSession);
  const target = resolveSessionEnvelope(runtime, store, session);
  if (!target) return;
  const envelopeChanged = !sameDisplayNameEnvelope(
    previousSession?.encryptedDisplayName,
    target.envelope,
  );
  if (!envelopeChanged && isCachedDisplayName(target.bundle, target.envelope)) return;
  await cacheDisplayNameSafely(store, target.envelope);
  if (!isActiveApprovedCloudVault(target.guard)) return;
  const decrypted = await tryDecryptDisplayName(target.bundle, runtime.keys, target.envelope);
  if (!isActiveApprovedCloudVault(target.guard)) return;
  const { changedName } = commitProfileDisplayNameState({
    bundle: target.bundle,
    envelope: target.envelope,
    displayName: decrypted,
  });
  if (decrypted !== undefined && (envelopeChanged || changedName)) {
    schedulePasskeyDisplayNameSignal(target.guard, {
      rpId: session.rpId,
      userId: target.bundle.id,
      displayName: decrypted,
      envelope: target.envelope,
    });
  }
}

export async function updateCloudAccountDisplayName(
  runtime: VaultRuntime,
  actions: Dependencies,
  displayName: string,
): Promise<PasskeySignalResult> {
  const normalized = v.parse(accountDisplayNameSchema, displayName);
  const applied = await withSessionChange(async () => {
    await actions.keys.requireKeyChangeCloud();
    const store = runtime.requireStore();
    const { bundle, session } = useVault.getState();
    if (!bundle || !session?.approved || session.userId !== bundle.id) {
      throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
    }
    const guard = makeVaultGuard(runtime, store, bundle.id);
    assertActiveApprovedCloudVault(guard, actions);
    const encrypted = await encryptAccountDisplayName(bundle, runtime.keys, normalized);
    assertActiveApprovedCloudVault(guard, actions);
    await api.v1.account.displayName.update({
      expectedUserId: bundle.id,
      encryptedDisplayName: encrypted,
      ...(PQ_REVIEW ? { keyVersion: notesKeyVersion(bundle) } : {}),
    });
    assertActiveApprovedCloudVault(guard, actions);
    await cacheDisplayNameSafely(store, encrypted);
    assertActiveApprovedCloudVault(guard, actions);
    const { session: latestSession } = commitProfileDisplayNameState({
      bundle,
      envelope: encrypted,
      displayName: normalized,
    });
    return { rpId: latestSession?.rpId ?? session.rpId, userId: bundle.id, guard, encrypted };
  });
  if (
    !isActiveApprovedCloudVault(applied.guard) ||
    !sameDisplayNameEnvelope(useVault.getState().session?.encryptedDisplayName, applied.encrypted)
  ) {
    return "failed";
  }
  return signalPasskeyUserDetails({
    rpId: applied.rpId,
    userId: applied.userId,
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
    await cacheDisplayNameSafely(store, encryptedDisplayName);
  }
}

export async function cacheMigratedDisplayName(
  store: LocalStore,
  userId: string,
  profile?: { previous: Envelope; next: Envelope },
) {
  const current = useVault.getState().session;
  if (
    !profile ||
    current?.userId !== userId ||
    !sameDisplayNameEnvelope(current.encryptedDisplayName, profile.previous)
  ) {
    return;
  }
  set({ session: { ...current, encryptedDisplayName: profile.next } });
  await cacheDisplayNameSafely(store, profile.next);
}
