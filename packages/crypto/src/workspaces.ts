import * as v from "valibot";
import {
  requireValue,
  type KeyBundle,
  workspaceNameSchema,
  type Envelope,
  type Workspace,
} from "@veylo/shared";
import { encoder, random, aes, seal, open, itemKey, type Unlocked } from "./primitives";
const workspaceAAD = (id: string, purpose: string) => `veylo:workspace:1:${id}:${purpose}`;
export async function wrapWorkspaceKey(
  bundle: KeyBundle,
  keys: Unlocked,
  id: string,
  raw: Uint8Array,
) {
  const vault = requireValue(bundle.vaults.find((entry) => entry.kind === "notes"));
  return {
    vaultId: vault.id,
    keyVersion: vault.keyVersion,
    wrappedKey: await seal(
      itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
      raw,
      workspaceAAD(id, `member:${bundle.id}`),
    ),
  };
}
export async function workspaceKeyBytes(keys: Unlocked, bundle: KeyBundle, workspace: Workspace) {
  if (
    !workspace.access ||
    !bundle.vaults.some((vault) => vault.id === requireValue(workspace.access).vaultId)
  ) {
    throw new Error("ワークスペースの鍵が不正です");
  }
  const raw = await open(
    itemKey(keys, workspace.access),
    workspace.access.wrappedKey,
    workspaceAAD(workspace.id, `member:${bundle.id}`),
  );
  if (raw.length !== 32 * (workspace.keyVersion ?? 1)) {
    raw.fill(0);
    throw new Error("ワークスペースの鍵が不正です");
  }
  return raw;
}
async function importWorkspaceKeys(keys: Unlocked, id: string, raw: Uint8Array) {
  for (let offset = 0; offset < raw.length; offset += 32) {
    const key = await aes(raw.subarray(offset, offset + 32));
    keys.set(`${id}:${offset / 32 + 1}`, key);
    if (offset + 32 === raw.length) keys.set(id, key);
  }
}
export async function unlockWorkspaces(keys: Unlocked, bundle: KeyBundle, workspaces: Workspace[]) {
  for (const workspace of workspaces) {
    if (!workspace.access) continue;
    if (bundle.vaults.some((vault) => vault.id === workspace.id)) {
      throw new Error("ワークスペースの識別情報が不正です");
    }
    const raw = await workspaceKeyBytes(keys, bundle, workspace);
    try {
      await importWorkspaceKeys(keys, workspace.id, raw);
    } finally {
      raw.fill(0);
    }
  }
}
export async function encryptWorkspaceName(key: CryptoKey, id: string, name: string) {
  return seal(key, encoder.encode(v.parse(workspaceNameSchema, name)), workspaceAAD(id, "name"));
}
export function previousWorkspaceNameKeys(keys: Unlocked, bundle: KeyBundle, workspace: Workspace) {
  const generation = workspace.keyVersion ?? 1;
  const versions = workspace.access
    ? Array.from({ length: generation - 1 }, (_, index) => generation - 1 - index)
    : requireValue(bundle.vaults.find(({ id }) => id === workspace.id)).previous.map(
        ({ keyVersion }) => keyVersion,
      );
  return versions.map((keyVersion) => itemKey(keys, { vaultId: workspace.id, keyVersion }));
}
export async function decryptWorkspaceName(
  key: CryptoKey,
  workspace: Workspace,
  previous: CryptoKey[] = [],
) {
  if (!workspace.metadata) return "マイワークスペース"; // v1 names have no keyVersion; retained VMKs also recover names made before rotation.
  for (let index = 0; ; index++) {
    try {
      return v.parse(
        workspaceNameSchema,
        new TextDecoder().decode(
          await open(
            index === 0 ? key : previous[index - 1],
            workspace.metadata,
            workspaceAAD(workspace.id, "name"),
          ),
        ),
      );
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        error.name !== "OperationError" ||
        index === previous.length
      ) {
        throw error;
      }
    }
  }
}
export async function newWorkspace(
  bundle: KeyBundle,
  keys: Unlocked,
  name: string,
): Promise<Workspace> {
  const id = crypto.randomUUID();
  const raw = random();
  try {
    return {
      id,
      ownerId: bundle.id,
      metadata: await encryptWorkspaceName(await aes(raw), id, name),
      access: await wrapWorkspaceKey(bundle, keys, id, raw),
    };
  } finally {
    raw.fill(0);
  }
}
export async function rotateWorkspace(bundle: KeyBundle, keys: Unlocked, workspace: Workspace) {
  const version = workspace.keyVersion ?? 1;
  if (version >= 101) throw new Error("ワークスペースの鍵の更新上限に達しました");
  const previous = await workspaceKeyBytes(keys, bundle, workspace);
  const raw = new Uint8Array(previous.length + 32);
  const next = random();
  try {
    raw.set(previous);
    raw.set(next, previous.length);
    const name = await decryptWorkspaceName(
      requireValue(keys.get(workspace.id)),
      workspace,
      previousWorkspaceNameKeys(keys, bundle, workspace),
    );
    return {
      ...workspace,
      keyVersion: version + 1,
      metadata: await encryptWorkspaceName(await aes(next), workspace.id, name),
      access: await wrapWorkspaceKey(bundle, keys, workspace.id, raw),
    };
  } finally {
    previous.fill(0);
    next.fill(0);
    raw.fill(0);
  }
}
export async function encryptWorkspaceInvitation(
  raw: Uint8Array,
  id: string,
  invitationId: string,
  secret: string,
) {
  return seal(await aes(secret), raw, workspaceAAD(id, `invite:${invitationId}`));
}
export async function openWorkspaceInvitation(
  encrypted: Envelope,
  id: string,
  invitationId: string,
  secret: string,
) {
  const raw = await open(await aes(secret), encrypted, workspaceAAD(id, `invite:${invitationId}`));
  if (raw.length < 32 || raw.length > 32 * 101 || raw.length % 32 !== 0) {
    raw.fill(0);
    throw new Error("招待コードが不正です");
  }
  return raw;
}
