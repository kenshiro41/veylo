import * as v from "valibot";
import {
  accountDisplayNameSchema,
  attachmentSchema,
  avatarMimeTypeSchema,
  idSchema,
  MAX_AVATAR_BYTES,
  requireValue,
  type Attachment,
  type Envelope,
  type KeyBundle,
} from "@veylo/shared";
import { checkedObject } from "@veylo/shared/validation";
import {
  aes,
  encoder,
  itemKey,
  open,
  random,
  retiredKeyVersions,
  seal,
  type Unlocked,
} from "./primitives";

const accountDisplayNameAAD = (userId: string) => `veylo:account:1:${userId}:display-name`;
const accountAvatarRefAAD = (userId: string) => `veylo:account:1:${userId}:avatar-ref`;

const accountAvatarAssetAAD = (
  params: { userId: string; vaultId: string; avatarId: string; keyVersion: number },
  purpose: "account-avatar-key" | "account-avatar",
) =>
  JSON.stringify([
    "veylo",
    1,
    purpose,
    params.userId,
    params.vaultId,
    params.avatarId,
    params.keyVersion,
  ]);

const workspaceProfileAAD = (params: {
  workspaceId: string;
  userId: string;
  keyVersion: number;
  revision: number;
}) =>
  JSON.stringify([
    "veylo",
    1,
    "workspace-profile",
    params.workspaceId,
    params.userId,
    params.keyVersion,
    params.revision,
  ]);

const workspaceProfileAvatarAAD = (
  params: {
    workspaceId: string;
    userId: string;
    avatarId: string;
    keyVersion: number;
    revision: number;
  },
  purpose: "workspace-profile-avatar-key" | "workspace-profile-avatar",
) =>
  JSON.stringify([
    "veylo",
    1,
    purpose,
    params.workspaceId,
    params.userId,
    params.avatarId,
    params.keyVersion,
    params.revision,
  ]);

export const accountAvatarRefSchema = checkedObject({
  avatarId: idSchema,
  mimeType: avatarMimeTypeSchema,
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
export type AccountAvatarRef = v.InferOutput<typeof accountAvatarRefSchema>;

export const workspaceProfilePayloadSchema = v.pipe(
  checkedObject({
    displayName: v.optional(accountDisplayNameSchema),
    avatarId: v.optional(idSchema),
    avatarMime: v.optional(avatarMimeTypeSchema),
  }),
  v.check((value) => Boolean(value.avatarId) === Boolean(value.avatarMime)),
);
export type WorkspaceProfilePayload = v.InferOutput<typeof workspaceProfilePayloadSchema>;

function personalNotesVault(bundle: KeyBundle) {
  return requireValue(bundle.vaults.find((vault) => vault.kind === "notes"));
}

export function workspaceProfileKeySlot(workspaceId: string, keyVersion: number) {
  return `${workspaceId}:profile:${keyVersion}`;
}

export async function deriveWorkspaceProfileKey(
  rawWorkspaceKey: Uint8Array,
  workspaceId: string,
  keyVersion: number,
): Promise<CryptoKey> {
  if (rawWorkspaceKey.length !== 32) {
    throw new Error("ワークスペースの鍵が不正です");
  }
  const copy = new Uint8Array(rawWorkspaceKey);
  try {
    const source = await crypto.subtle.importKey("raw", copy, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: encoder.encode("veylo:workspace-profile-key:1"),
        info: encoder.encode(
          JSON.stringify(["veylo", 1, "workspace-profile", workspaceId, keyVersion]),
        ),
      },
      source,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    copy.fill(0);
  }
}

function assertAvatarBytes(bytes: Uint8Array) {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_AVATAR_BYTES) {
    throw new Error("アバター画像は128KB以内の有効な画像にしてください");
  }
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
  const versions = [vault.keyVersion, ...retiredKeyVersions(keys, vault.id, vault.keyVersion)];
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

export async function encryptAccountAvatarRef(
  bundle: KeyBundle,
  keys: Unlocked,
  ref: AccountAvatarRef,
): Promise<Envelope> {
  const normalized = v.parse(accountAvatarRefSchema, ref);
  const vault = personalNotesVault(bundle);
  return seal(
    itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
    encoder.encode(JSON.stringify(normalized)),
    accountAvatarRefAAD(bundle.id),
  );
}

export async function decryptAccountAvatarRef(
  bundle: KeyBundle,
  keys: Unlocked,
  encrypted: Envelope | null | undefined,
): Promise<AccountAvatarRef | undefined> {
  if (!encrypted) return undefined;
  const vault = personalNotesVault(bundle);
  const versions = [vault.keyVersion, ...retiredKeyVersions(keys, vault.id, vault.keyVersion)];
  const aad = accountAvatarRefAAD(bundle.id);
  for (let index = 0; index < versions.length; index++) {
    const key =
      keys.get(`${vault.id}:${versions[index]}`) ?? (index === 0 ? keys.get(vault.id) : undefined);
    if (!key) continue;
    try {
      const plaintext = new TextDecoder().decode(await open(key, encrypted, aad));
      return v.parse(accountAvatarRefSchema, JSON.parse(plaintext));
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
  throw new Error("アバター情報の復号鍵が見つかりません");
}

export async function encryptAccountAvatar(
  bundle: KeyBundle,
  keys: Unlocked,
  bytes: Uint8Array,
  avatarId = crypto.randomUUID(),
): Promise<Attachment> {
  assertAvatarBytes(bytes);
  const vault = personalNotesVault(bundle);
  const vmk = itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion });
  const raw = random();
  try {
    const aadContext = {
      userId: bundle.id,
      vaultId: vault.id,
      avatarId,
      keyVersion: vault.keyVersion,
    };
    return {
      id: avatarId,
      vaultId: vault.id,
      keyVersion: vault.keyVersion,
      wrappedKey: await seal(vmk, raw, accountAvatarAssetAAD(aadContext, "account-avatar-key")),
      content: await seal(
        await aes(raw),
        bytes,
        accountAvatarAssetAAD(aadContext, "account-avatar"),
      ),
    };
  } finally {
    raw.fill(0);
  }
}

export async function decryptAccountAvatar(
  bundle: KeyBundle,
  keys: Unlocked,
  input: unknown,
): Promise<Uint8Array<ArrayBuffer>> {
  const asset = v.parse(attachmentSchema, input);
  const vault = personalNotesVault(bundle);
  if (asset.vaultId !== vault.id) {
    throw new Error("アバターの保管庫が一致しません");
  }
  const vmk = itemKey(keys, asset);
  const aadContext = {
    userId: bundle.id,
    vaultId: asset.vaultId,
    avatarId: asset.id,
    keyVersion: asset.keyVersion,
  };
  const raw = await open(
    vmk,
    asset.wrappedKey,
    accountAvatarAssetAAD(aadContext, "account-avatar-key"),
  );
  try {
    const decrypted = await open(
      await aes(raw),
      asset.content,
      accountAvatarAssetAAD(aadContext, "account-avatar"),
    );
    assertAvatarBytes(decrypted);
    return decrypted;
  } finally {
    raw.fill(0);
  }
}

function requireWorkspaceProfileKey(keys: Unlocked, workspaceId: string, keyVersion: number) {
  const key = keys.get(workspaceProfileKeySlot(workspaceId, keyVersion));
  if (!key) throw new Error("共有プロフィール鍵が見つかりません");
  return key;
}

export async function encryptWorkspaceMemberProfile(
  keys: Unlocked,
  context: { workspaceId: string; userId: string; keyVersion: number; revision: number },
  payload: WorkspaceProfilePayload,
): Promise<Envelope> {
  const normalized = v.parse(workspaceProfilePayloadSchema, payload);
  const profileKey = requireWorkspaceProfileKey(keys, context.workspaceId, context.keyVersion);
  return seal(profileKey, encoder.encode(JSON.stringify(normalized)), workspaceProfileAAD(context));
}

export async function decryptWorkspaceMemberProfile(
  keys: Unlocked,
  params: {
    workspaceId: string;
    userId: string;
    keyVersion: number;
    revision: number;
    ciphertext: Envelope;
  },
  expectedKeyVersion: number,
): Promise<WorkspaceProfilePayload> {
  if (params.keyVersion !== expectedKeyVersion) {
    throw new Error("旧世代の共有プロフィールは復号できません");
  }
  const profileKey = requireWorkspaceProfileKey(keys, params.workspaceId, expectedKeyVersion);
  const bytes = await open(
    profileKey,
    params.ciphertext,
    workspaceProfileAAD({
      workspaceId: params.workspaceId,
      userId: params.userId,
      keyVersion: params.keyVersion,
      revision: params.revision,
    }),
  );
  try {
    return v.parse(workspaceProfilePayloadSchema, JSON.parse(new TextDecoder().decode(bytes)));
  } finally {
    bytes.fill(0);
  }
}

export async function encryptWorkspaceMemberAvatar(
  keys: Unlocked,
  context: { workspaceId: string; userId: string; keyVersion: number; revision: number },
  bytes: Uint8Array,
  avatarId = crypto.randomUUID(),
): Promise<Attachment> {
  assertAvatarBytes(bytes);
  const profileKey = requireWorkspaceProfileKey(keys, context.workspaceId, context.keyVersion);
  const raw = random();
  try {
    const aadContext = { ...context, avatarId };
    return {
      id: avatarId,
      vaultId: context.workspaceId,
      keyVersion: context.keyVersion,
      wrappedKey: await seal(
        profileKey,
        raw,
        workspaceProfileAvatarAAD(aadContext, "workspace-profile-avatar-key"),
      ),
      content: await seal(
        await aes(raw),
        bytes,
        workspaceProfileAvatarAAD(aadContext, "workspace-profile-avatar"),
      ),
    };
  } finally {
    raw.fill(0);
  }
}

export async function decryptWorkspaceMemberAvatar(
  keys: Unlocked,
  context: {
    workspaceId: string;
    userId: string;
    expectedKeyVersion: number;
    revision: number;
    expectedAvatarId: string;
  },
  input: unknown,
): Promise<Uint8Array<ArrayBuffer>> {
  const asset = v.parse(attachmentSchema, input);
  if (
    asset.vaultId !== context.workspaceId ||
    asset.id !== context.expectedAvatarId ||
    asset.keyVersion !== context.expectedKeyVersion
  ) {
    throw new Error("共有アバターの識別情報が一致しません");
  }
  const profileKey = requireWorkspaceProfileKey(
    keys,
    context.workspaceId,
    context.expectedKeyVersion,
  );
  const aadContext = {
    workspaceId: context.workspaceId,
    userId: context.userId,
    avatarId: asset.id,
    keyVersion: asset.keyVersion,
    revision: context.revision,
  };
  const raw = await open(
    profileKey,
    asset.wrappedKey,
    workspaceProfileAvatarAAD(aadContext, "workspace-profile-avatar-key"),
  );
  try {
    const decrypted = await open(
      await aes(raw),
      asset.content,
      workspaceProfileAvatarAAD(aadContext, "workspace-profile-avatar"),
    );
    assertAvatarBytes(decrypted);
    return decrypted;
  } finally {
    raw.fill(0);
  }
}
