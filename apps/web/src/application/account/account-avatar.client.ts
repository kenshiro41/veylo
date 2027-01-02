import * as v from "valibot";
import type { AvatarCrop } from "@/application/account/avatar-crop";
import {
  processAvatarFile,
  validateDecryptedAvatarBytes,
} from "@/application/account/avatar-image.client";
import { withSessionChange } from "@/application/account/passkeys.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import {
  assertActiveApprovedCloudVault,
  isActiveApprovedCloudVault,
  makeVaultGuard,
} from "@/application/account/vault-guard.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  type AccountAvatarRef,
  decryptAccountAvatar,
  decryptAccountAvatarRef,
  encryptAccountAvatar,
  encryptAccountAvatarRef,
  type Unlocked,
} from "@veylo/crypto";
import {
  accountAvatarRefEnvelopeSchema,
  attachmentSchema,
  type Attachment,
  type AvatarMimeType,
  type Envelope,
  type KeyBundle,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

type Dependencies = {
  keys: Pick<VaultAccountKeys, "requireKeyChangeCloud">;
  transition: Pick<VaultTransitions, "assertNotLocked">;
};

const AVATAR_REF_META_KEY = "encryptedAvatar";
const AVATAR_ASSET_META_KEY = "encryptedAvatarAsset";

export function sameAvatarEnvelope(
  a: Envelope | null | undefined,
  b: Envelope | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.iv === b.iv && a.data === b.data;
}

async function readStoredAvatarRef(store: LocalStore): Promise<Envelope | undefined> {
  try {
    const parsed = v.safeParse(
      v.optional(accountAvatarRefEnvelopeSchema),
      (await store.meta.get(AVATAR_REF_META_KEY))?.value,
    );
    return parsed.success ? parsed.output : undefined;
  } catch {
    return undefined;
  }
}

async function cacheAvatarRefSafely(store: LocalStore, envelope: Envelope | null): Promise<void> {
  try {
    if (envelope) await store.meta.put({ key: AVATAR_REF_META_KEY, value: envelope });
    else await store.meta.delete(AVATAR_REF_META_KEY);
  } catch {
    // Caching the optional avatar reference must not break unlock or sync.
  }
}

async function readStoredAvatarAsset(store: LocalStore): Promise<Attachment | undefined> {
  try {
    const parsed = v.safeParse(
      v.optional(attachmentSchema),
      (await store.meta.get(AVATAR_ASSET_META_KEY))?.value,
    );
    return parsed.success ? parsed.output : undefined;
  } catch {
    return undefined;
  }
}

async function cacheAvatarAssetSafely(store: LocalStore, asset: Attachment | null): Promise<void> {
  try {
    if (asset) await store.meta.put({ key: AVATAR_ASSET_META_KEY, value: asset });
    else await store.meta.delete(AVATAR_ASSET_META_KEY);
  } catch {
    // Caching the optional encrypted avatar must not break unlock or sync.
  }
}

function setAccountAvatarUrl(runtime: VaultRuntime, nextUrl: string | undefined) {
  const previous = useVault.getState().accountAvatarUrl;
  if (previous && previous !== nextUrl) runtime.releaseAttachmentUrl(previous);
  if (nextUrl) runtime.attachmentUrls.add(nextUrl);
  if (previous !== nextUrl) useVault.setState({ accountAvatarUrl: nextUrl });
}

async function resolveAvatarRef(
  store: LocalStore,
  bundle: KeyBundle,
  keys: Unlocked,
): Promise<AccountAvatarRef | undefined> {
  const currentSession = useVault.getState().session;
  const sessionEnvelope =
    currentSession?.userId === bundle.id ? currentSession.encryptedAvatar : undefined;
  const stored = await readStoredAvatarRef(store);
  if (sessionEnvelope !== undefined && !sameAvatarEnvelope(stored, sessionEnvelope)) {
    await cacheAvatarRefSafely(store, sessionEnvelope);
  }
  const target = sessionEnvelope !== undefined ? sessionEnvelope : stored;
  if (!target) return undefined;
  try {
    return await decryptAccountAvatarRef(bundle, keys, target);
  } catch {
    return undefined;
  }
}

export async function readPersonalAvatarBytes(
  store: LocalStore,
  bundle: KeyBundle,
  keys: Unlocked,
): Promise<{ avatarId: string; mimeType: AvatarMimeType; bytes: Uint8Array<ArrayBuffer> } | null> {
  const ref = await resolveAvatarRef(store, bundle, keys);
  if (!ref) return null;
  let asset = await readStoredAvatarAsset(store);
  if (!asset || asset.id !== ref.avatarId) {
    const state = useVault.getState();
    if (!state.session?.approved || state.session.userId !== bundle.id || !navigator.onLine) {
      return null;
    }
    try {
      asset = await api.v1.account.avatar.get(ref.avatarId);
      await cacheAvatarAssetSafely(store, asset);
    } catch {
      return null;
    }
  }
  try {
    const bytes = await decryptAccountAvatar(bundle, keys, asset);
    const mimeType = validateDecryptedAvatarBytes(bytes);
    return { avatarId: ref.avatarId, mimeType, bytes };
  } catch {
    return null;
  }
}

export async function resolveAccountAvatar(
  runtime: VaultRuntime,
  store: LocalStore,
  bundle: KeyBundle,
  keys: Unlocked,
): Promise<string | undefined> {
  const epoch = runtime.generation;
  const avatar = await readPersonalAvatarBytes(store, bundle, keys);
  if (!avatar) {
    if (runtime.generation === epoch) setAccountAvatarUrl(runtime, undefined);
    return undefined;
  }
  try {
    if (runtime.generation !== epoch) return undefined;
    const url = URL.createObjectURL(new Blob([avatar.bytes], { type: avatar.mimeType }));
    setAccountAvatarUrl(runtime, url);
    return url;
  } finally {
    avatar.bytes.fill(0);
  }
}

export async function updateCloudAccountAvatar(
  runtime: VaultRuntime,
  actions: Dependencies,
  file: File,
  crop?: AvatarCrop,
): Promise<void> {
  const processed = await processAvatarFile(file, crop);
  try {
    await withSessionChange(async () => {
      await actions.keys.requireKeyChangeCloud();
      const store = runtime.requireStore();
      const { bundle, session } = useVault.getState();
      if (!bundle || !session?.approved || session.userId !== bundle.id) {
        throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
      }
      const guard = makeVaultGuard(runtime, store, bundle.id);
      assertActiveApprovedCloudVault(guard, actions);
      const previousRef = await resolveAvatarRef(store, bundle, runtime.keys);
      const nextRevision = (previousRef?.revision ?? 0) + 1;
      const avatarId = crypto.randomUUID();
      const asset = await encryptAccountAvatar(bundle, runtime.keys, processed.bytes, avatarId);
      const encryptedAvatar = await encryptAccountAvatarRef(bundle, runtime.keys, {
        avatarId,
        mimeType: processed.mimeType,
        revision: nextRevision,
      });
      assertActiveApprovedCloudVault(guard, actions);
      await api.v1.account.avatar.update({
        expectedUserId: bundle.id,
        encryptedAvatar,
        asset,
      });
      assertActiveApprovedCloudVault(guard, actions);
      await cacheAvatarRefSafely(store, encryptedAvatar);
      await cacheAvatarAssetSafely(store, asset);
      if (!isActiveApprovedCloudVault(guard)) return;
      const currentSession = useVault.getState().session;
      if (currentSession?.userId === bundle.id) {
        useVault.setState({ session: { ...currentSession, encryptedAvatar } });
      }
      const url = URL.createObjectURL(new Blob([processed.bytes], { type: processed.mimeType }));
      setAccountAvatarUrl(runtime, url);
    });
  } finally {
    processed.bytes.fill(0);
  }
}

export async function removeCloudAccountAvatar(
  runtime: VaultRuntime,
  actions: Dependencies,
): Promise<void> {
  await withSessionChange(async () => {
    await actions.keys.requireKeyChangeCloud();
    const store = runtime.requireStore();
    const { bundle, session } = useVault.getState();
    if (!bundle || !session?.approved || session.userId !== bundle.id) {
      throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
    }
    const guard = makeVaultGuard(runtime, store, bundle.id);
    assertActiveApprovedCloudVault(guard, actions);
    await api.v1.account.avatar.remove({ expectedUserId: bundle.id });
    assertActiveApprovedCloudVault(guard, actions);
    await cacheAvatarRefSafely(store, null);
    await cacheAvatarAssetSafely(store, null);
    if (!isActiveApprovedCloudVault(guard)) return;
    const currentSession = useVault.getState().session;
    if (currentSession?.userId === bundle.id) {
      useVault.setState({ session: { ...currentSession, encryptedAvatar: null } });
    }
    setAccountAvatarUrl(runtime, undefined);
  });
}
