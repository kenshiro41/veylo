import * as v from "valibot";
import {
  type PasskeyKey,
  type PasskeySignalResult,
  registerSpare,
  signalPasskeyUserDetails,
  withSessionChange,
} from "@/application/account/passkeys.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { ApiError, api } from "@veylo/api-client";
import { decryptAccountDisplayName, encryptAccountDisplayName, type Unlocked } from "@veylo/crypto";
import {
  accountDisplayNameEnvelopeSchema,
  accountDisplayNameSchema,
  type Envelope,
  isRecord,
  type KeyBundle,
  type Session,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

const set = useVault.setState;

type ActiveVaultGuard = {
  runtime: VaultRuntime;
  store: LocalStore;
  bundleId: string;
  lockEpoch: number;
  accountEpoch: number;
  sessionEpoch: number;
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

function rememberResolved(bundle: KeyBundle, envelope: Envelope): void {
  lastResolved = {
    bundleId: bundle.id,
    keyVersion: notesKeyVersion(bundle),
    iv: envelope.iv,
    data: envelope.data,
  };
}

async function readStoredDisplayName(store: LocalStore): Promise<Envelope | undefined> {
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

async function cacheDisplayNameSafely(store: LocalStore, envelope: Envelope): Promise<void> {
  try {
    await store.meta.put({ key: "encryptedDisplayName", value: envelope });
  } catch {
    // Caching the optional encrypted profile must not break unlock, refresh, or sync.
  }
}

function isActiveApprovedCloudVault(guard: ActiveVaultGuard) {
  const { runtime, store, bundleId, lockEpoch, accountEpoch, sessionEpoch } = guard;
  const state = useVault.getState();
  return (
    runtime.lockGeneration === lockEpoch &&
    runtime.accountGeneration === accountEpoch &&
    runtime.sessionGeneration === sessionEpoch &&
    runtime.store === store &&
    state.phase === "open" &&
    state.bundle?.id === bundleId &&
    state.session?.approved === true &&
    state.session.userId === bundleId
  );
}

function assertActiveApprovedCloudVault(guard: ActiveVaultGuard, actions: VaultActions) {
  actions.assertNotLocked(guard.lockEpoch);
  if (!isActiveApprovedCloudVault(guard)) {
    throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
  }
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
  try {
    const decrypted = await decryptAccountDisplayName(bundle, opened, target);
    if (decrypted !== undefined) rememberResolved(bundle, target);
    return decrypted;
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

async function tryDecryptDisplayName(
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

function makeGuard(
  runtime: VaultRuntime,
  store: LocalStore,
  bundleId: string,
  lockEpoch = runtime.lockGeneration,
): ActiveVaultGuard {
  return {
    runtime,
    store,
    bundleId,
    lockEpoch,
    accountEpoch: runtime.accountGeneration,
    sessionEpoch: runtime.sessionGeneration,
  };
}

function captureActiveGuard(
  runtime: VaultRuntime,
  store: LocalStore,
  userId: string,
): { bundle: KeyBundle; guard: ActiveVaultGuard } | undefined {
  const { phase, bundle } = useVault.getState();
  if (phase !== "open" || !bundle || bundle.id !== userId || runtime.store !== store) return;
  return { bundle, guard: makeGuard(runtime, store, bundle.id) };
}

function applyResolvedDisplayName(
  bundle: KeyBundle,
  envelope: Envelope,
  decrypted: string | undefined,
): void {
  if (decrypted !== undefined) rememberResolved(bundle, envelope);
  if (useVault.getState().accountDisplayName !== decrypted) set({ accountDisplayName: decrypted });
}

export async function reconcileSessionDisplayName(
  runtime: VaultRuntime,
  store: LocalStore,
  session: Session,
  previousSession?: Session | null,
): Promise<void> {
  const envelope = session.approved ? session.encryptedDisplayName : undefined;
  const active = envelope ? captureActiveGuard(runtime, store, session.userId) : undefined;
  if (!envelope || !active) return;
  if (
    sameDisplayNameEnvelope(previousSession?.encryptedDisplayName, envelope) &&
    isCachedDisplayName(active.bundle, envelope)
  )
    return;
  await cacheDisplayNameSafely(store, envelope);
  if (!isActiveApprovedCloudVault(active.guard)) return;
  const decrypted = await tryDecryptDisplayName(active.bundle, runtime.keys, envelope);
  if (!isActiveApprovedCloudVault(active.guard)) return;
  applyResolvedDisplayName(active.bundle, envelope, decrypted);
}

export async function resolveDisplayNameForSparePasskey(params: {
  runtime: VaultRuntime;
  actions: VaultActions;
  store: LocalStore;
  bundle: KeyBundle;
  lockEpoch: number;
}): Promise<{ displayName: string | undefined; encryptedDisplayName: Envelope | null }> {
  const { runtime, actions, store, bundle, lockEpoch } = params;
  const guard = makeGuard(runtime, store, bundle.id, lockEpoch);
  assertActiveApprovedCloudVault(guard, actions);
  const latestSession = await api.v1.me();
  assertActiveApprovedCloudVault(guard, actions);
  if (!latestSession.approved || latestSession.userId !== bundle.id) {
    throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
  }
  const serverEnvelope = latestSession.encryptedDisplayName ?? null;
  if (serverEnvelope) {
    await cacheDisplayNameSafely(store, serverEnvelope);
    assertActiveApprovedCloudVault(guard, actions);
  }
  const envelope = serverEnvelope ?? (await readStoredDisplayName(store));
  if (!envelope) return { displayName: undefined, encryptedDisplayName: serverEnvelope };
  let decrypted: string | undefined;
  try {
    decrypted = await decryptAccountDisplayName(bundle, runtime.keys, envelope);
  } catch {
    throw new Error("アカウント表示名の復号に失敗しました。最新の状態でやり直してください");
  }
  assertActiveApprovedCloudVault(guard, actions);
  if (decrypted !== undefined) rememberResolved(bundle, envelope);
  set({ accountDisplayName: decrypted, session: latestSession });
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

type PostSpareParams = {
  runtime: VaultRuntime;
  store: LocalStore;
  bundle: KeyBundle;
  usedEnvelope: Envelope | null;
};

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
  )
    return current;
  await cacheDisplayNameSafely(params.store, nextEnvelope);
  if (!isActiveApprovedCloudVault(params.guard)) return null;
  rememberResolved(params.bundle, nextEnvelope);
  set({
    accountDisplayName: decrypted,
    session: { ...current, encryptedDisplayName: nextEnvelope },
  });
  return current;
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
  if (!pending || !isActiveApprovedCloudVault(active.guard)) return;
  if (!sameDisplayNameEnvelope(useVault.getState().session?.encryptedDisplayName, pending.envelope))
    return;
  signalPasskeyUserDetails(pending).catch(() => {});
}

function isDisplayNameConflict(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    isRecord(error.data) &&
    error.data.error === "DISPLAY_NAME_CONFLICT"
  );
}

export async function registerSpareWithFreshDisplayName(params: {
  runtime: VaultRuntime;
  actions: VaultActions;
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

export async function updateCloudAccountDisplayName(
  runtime: VaultRuntime,
  actions: VaultActions,
  displayName: string,
): Promise<PasskeySignalResult> {
  const normalized = v.parse(accountDisplayNameSchema, displayName);
  const applied = await withSessionChange(async () => {
    await actions.requireKeyChangeCloud();
    const store = runtime.requireStore();
    const { bundle, session } = useVault.getState();
    if (!bundle || !session?.approved || session.userId !== bundle.id) {
      throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
    }
    const guard = makeGuard(runtime, store, bundle.id);
    assertActiveApprovedCloudVault(guard, actions);
    const encrypted = await encryptAccountDisplayName(bundle, runtime.keys, normalized);
    assertActiveApprovedCloudVault(guard, actions);
    await api.v1.account.displayName.update({
      expectedUserId: bundle.id,
      encryptedDisplayName: encrypted,
    });
    assertActiveApprovedCloudVault(guard, actions);
    await cacheDisplayNameSafely(store, encrypted);
    assertActiveApprovedCloudVault(guard, actions);
    rememberResolved(bundle, encrypted);
    const latestSession = useVault.getState().session;
    set({
      accountDisplayName: normalized,
      ...(latestSession?.userId === bundle.id
        ? { session: { ...latestSession, encryptedDisplayName: encrypted } }
        : {}),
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
