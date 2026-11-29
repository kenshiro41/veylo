import * as v from "valibot";
import {
  type PasskeySignalResult,
  signalPasskeyUserDetails,
  withSessionChange,
} from "@/application/account/passkeys.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import { decryptAccountDisplayName, encryptAccountDisplayName, type Unlocked } from "@veylo/crypto";
import {
  accountDisplayNameEnvelopeSchema,
  accountDisplayNameSchema,
  type Envelope,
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

async function readStoredDisplayName(store: LocalStore): Promise<Envelope | undefined> {
  const parsed = v.safeParse(
    v.optional(accountDisplayNameEnvelopeSchema),
    (await store.meta.get("encryptedDisplayName"))?.value,
  );
  return parsed.success ? parsed.output : undefined;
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

function captureActiveGuard(
  runtime: VaultRuntime,
  store: LocalStore,
  userId: string,
): { bundle: KeyBundle; guard: ActiveVaultGuard } | undefined {
  const { phase, bundle } = useVault.getState();
  if (phase !== "open" || !bundle || bundle.id !== userId || runtime.store !== store) return;
  return {
    bundle,
    guard: {
      runtime,
      store,
      bundleId: bundle.id,
      lockEpoch: runtime.lockGeneration,
      accountEpoch: runtime.accountGeneration,
      sessionEpoch: runtime.sessionGeneration,
    },
  };
}

export async function reconcileSessionDisplayName(
  runtime: VaultRuntime,
  store: LocalStore,
  session: Session,
): Promise<void> {
  const envelope = session.approved ? session.encryptedDisplayName : undefined;
  if (!envelope) return;
  const active = captureActiveGuard(runtime, store, session.userId);
  if (!active) return;
  await store.meta.put({ key: "encryptedDisplayName", value: envelope });
  if (!isActiveApprovedCloudVault(active.guard)) return;
  const decrypted = await tryDecryptDisplayName(active.bundle, runtime.keys, envelope);
  if (!isActiveApprovedCloudVault(active.guard)) return;
  if (useVault.getState().accountDisplayName !== decrypted) set({ accountDisplayName: decrypted });
}

export async function resolveDisplayNameForSparePasskey(params: {
  runtime: VaultRuntime;
  actions: VaultActions;
  store: LocalStore;
  bundle: KeyBundle;
  lockEpoch: number;
}): Promise<string | undefined> {
  const { runtime, actions, store, bundle, lockEpoch } = params;
  const guard: ActiveVaultGuard = {
    runtime,
    store,
    bundleId: bundle.id,
    lockEpoch,
    accountEpoch: runtime.accountGeneration,
    sessionEpoch: runtime.sessionGeneration,
  };
  assertActiveApprovedCloudVault(guard, actions);
  const latestSession = await api.v1.me();
  assertActiveApprovedCloudVault(guard, actions);
  if (!latestSession.approved || latestSession.userId !== bundle.id) {
    throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
  }
  const envelope = latestSession.encryptedDisplayName ?? (await readStoredDisplayName(store));
  if (latestSession.encryptedDisplayName) {
    await store.meta.put({
      key: "encryptedDisplayName",
      value: latestSession.encryptedDisplayName,
    });
    assertActiveApprovedCloudVault(guard, actions);
  }
  if (!envelope) return undefined;
  let decrypted: string | undefined;
  try {
    decrypted = await decryptAccountDisplayName(bundle, runtime.keys, envelope);
  } catch {
    throw new Error("アカウント表示名の復号に失敗しました。最新の状態でやり直してください");
  }
  assertActiveApprovedCloudVault(guard, actions);
  set({ accountDisplayName: decrypted, session: latestSession });
  return decrypted;
}

export async function updateCloudAccountDisplayName(
  runtime: VaultRuntime,
  actions: VaultActions,
  displayName: string,
): Promise<PasskeySignalResult> {
  const normalized = v.parse(accountDisplayNameSchema, displayName);
  return withSessionChange(async () => {
    await actions.requireKeyChangeCloud();
    const store = runtime.requireStore();
    const { bundle, session } = useVault.getState();
    if (!bundle || !session?.approved || session.userId !== bundle.id) {
      throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
    }
    const guard: ActiveVaultGuard = {
      runtime,
      store,
      bundleId: bundle.id,
      lockEpoch: runtime.lockGeneration,
      accountEpoch: runtime.accountGeneration,
      sessionEpoch: runtime.sessionGeneration,
    };
    assertActiveApprovedCloudVault(guard, actions);
    const encrypted = await encryptAccountDisplayName(bundle, runtime.keys, normalized);
    assertActiveApprovedCloudVault(guard, actions);
    await api.v1.account.displayName.update({
      expectedUserId: bundle.id,
      encryptedDisplayName: encrypted,
    });
    assertActiveApprovedCloudVault(guard, actions);
    await store.meta.put({ key: "encryptedDisplayName", value: encrypted });
    assertActiveApprovedCloudVault(guard, actions);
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
