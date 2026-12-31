import * as v from "valibot";
import {
  requireValue,
  type KeyBundle,
  workspaceNameSchema,
  type Envelope,
  type Workspace,
} from "@veylo/shared";
import {
  MAX_LEGACY_KEYS,
  type KeyHistoryHead,
  type KeyHistorySegment,
} from "@veylo/shared/key-history";
import { deriveWorkspaceProfileKey, workspaceProfileKeySlot } from "./account-profile";
import { openKeyHistory, sealKeyHistorySegment } from "./key-history";
import {
  decoder,
  encoder,
  random,
  aes,
  seal,
  open,
  itemKey,
  retiredKeyVersions,
  type Unlocked,
} from "./primitives";
const workspaceAAD = (id: string, purpose: string) => `veylo:workspace:1:${id}:${purpose}`;

function keyWrapAAD(id: string, purpose: string, history?: KeyHistorySegment) {
  if (!history) return workspaceAAD(id, purpose);
  if (history.kind !== "workspace" || history.vaultId !== id) {
    throw new Error("ワークスペースの鍵履歴が不正です");
  }
  return JSON.stringify([
    "veylo",
    2,
    "workspace",
    id,
    purpose,
    history.head.keyVersion,
    history.head.digest,
  ]);
}

export type WorkspaceHistoryReader = (
  workspaceId: string,
  head: KeyHistoryHead,
) => Promise<unknown>;

const memberWrapPurpose = (userId: string, membershipId?: string) =>
  membershipId ? `member:${userId}:${membershipId}` : `member:${userId}`;

export async function wrapWorkspaceKey(
  bundle: KeyBundle,
  keys: Unlocked,
  id: string,
  ...[raw, history, membershipId]: [Uint8Array, KeyHistorySegment?, string?]
) {
  if (history && raw.length !== 32) throw new Error("ワークスペースの鍵が不正です");
  const vault = requireValue(bundle.vaults.find((entry) => entry.kind === "notes"));
  return {
    vaultId: vault.id,
    keyVersion: vault.keyVersion,
    ...(membershipId ? { membershipId } : {}),
    wrappedKey: await seal(
      itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
      raw,
      keyWrapAAD(id, memberWrapPurpose(bundle.id, membershipId), history),
    ),
  };
}
function assertWorkspaceKeyAccess(bundle: KeyBundle, workspace: Workspace) {
  if (!workspace.access) throw new Error("ワークスペースの鍵が不正です");
  if (!bundle.vaults.some((vault) => vault.id === requireValue(workspace.access).vaultId)) {
    throw new Error("ワークスペースの鍵が不正です");
  }
  const boundMembership = workspace.access.membershipId;
  if (boundMembership && workspace.membershipId && boundMembership !== workspace.membershipId) {
    throw new Error("ワークスペースの鍵が不正です");
  }
  return workspace.access;
}

export async function workspaceKeyBytes(keys: Unlocked, bundle: KeyBundle, workspace: Workspace) {
  const access = assertWorkspaceKeyAccess(bundle, workspace);
  const generation = workspace.keyVersion ?? 1;
  const { history } = workspace;
  if (history ? history.head.keyVersion !== generation : generation > MAX_LEGACY_KEYS) {
    throw new Error("ワークスペースの鍵が不正です");
  }
  const raw = await open(
    itemKey(keys, access),
    access.wrappedKey,
    keyWrapAAD(workspace.id, memberWrapPurpose(bundle.id, access.membershipId), history),
  );
  if (raw.length !== (history ? 32 : 32 * generation)) {
    raw.fill(0);
    throw new Error("ワークスペースの鍵が不正です");
  }
  return raw;
}
async function importWorkspaceKeys(
  keys: Unlocked,
  workspace: Workspace,
  raw: Uint8Array,
  load?: WorkspaceHistoryReader,
) {
  const { id, history } = workspace;
  if (history) {
    const current = await aes(raw);
    const profileKey = await deriveWorkspaceProfileKey(raw, id, history.head.keyVersion);
    const scope = { kind: "workspace" as const, vaultId: id };
    const retired = await openKeyHistory(current, scope, history.head, async (head) => {
      if (head.keyVersion === history.head.keyVersion) return history;
      if (!load) throw new Error("ワークスペースの鍵履歴を取得できません");
      return load(id, head);
    });
    for (const [version, key] of retired) keys.set(`${id}:${version}`, key);
    keys.set(`${id}:${history.head.keyVersion}`, current);
    keys.set(workspaceProfileKeySlot(id, history.head.keyVersion), profileKey);
    keys.set(id, current);
    return;
  }
  for (let offset = 0; offset < raw.length; offset += 32) {
    const slice = raw.subarray(offset, offset + 32);
    const version = offset / 32 + 1;
    const key = await aes(slice);
    keys.set(`${id}:${version}`, key);
    if (offset + 32 === raw.length) {
      keys.set(id, key);
      keys.set(
        workspaceProfileKeySlot(id, version),
        await deriveWorkspaceProfileKey(slice, id, version),
      );
    }
  }
}
export async function unlockWorkspaces(
  keys: Unlocked,
  bundle: KeyBundle,
  workspaces: Workspace[],
  load?: WorkspaceHistoryReader,
) {
  const candidate: Unlocked = new Map();
  for (const workspace of workspaces) {
    if (!workspace.access) continue;
    if (bundle.vaults.some((vault) => vault.id === workspace.id)) {
      throw new Error("ワークスペースの識別情報が不正です");
    }
    const raw = await workspaceKeyBytes(keys, bundle, workspace);
    try {
      await importWorkspaceKeys(candidate, workspace, raw, load);
    } finally {
      raw.fill(0);
    }
  }
  for (const [id, key] of candidate) keys.set(id, key);
}
export async function encryptWorkspaceName(key: CryptoKey, id: string, name: string) {
  return seal(key, encoder.encode(v.parse(workspaceNameSchema, name)), workspaceAAD(id, "name"));
}
export function previousWorkspaceNameKeys(keys: Unlocked, bundle: KeyBundle, workspace: Workspace) {
  const generation = workspace.access
    ? (workspace.keyVersion ?? 1)
    : requireValue(bundle.vaults.find(({ id }) => id === workspace.id)).keyVersion;
  const versions = retiredKeyVersions(keys, workspace.id, generation);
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
        decoder.decode(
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
  if (!Number.isSafeInteger(version + 1)) throw new Error("ワークスペースの鍵世代が不正です");
  const previous = await workspaceKeyBytes(keys, bundle, workspace);
  const next = random();
  let legacy: Uint8Array | undefined;
  try {
    const name = await decryptWorkspaceName(
      requireValue(keys.get(workspace.id)),
      workspace,
      previousWorkspaceNameKeys(keys, bundle, workspace),
    );
    const key = await aes(next);
    const history =
      workspace.history || version === MAX_LEGACY_KEYS
        ? await rotateWorkspaceHistory(workspace, version, previous, key)
        : undefined;
    if (!history) {
      legacy = new Uint8Array(previous.length + 32);
      legacy.set(previous);
      legacy.set(next, previous.length);
    }
    return {
      ...workspace,
      keyVersion: version + 1,
      ...(history ? { history } : {}),
      metadata: await encryptWorkspaceName(key, workspace.id, name),
      access: await wrapWorkspaceKey(bundle, keys, workspace.id, legacy ?? next, history),
    };
  } finally {
    previous.fill(0);
    next.fill(0);
    legacy?.fill(0);
  }
}

export function rotateWorkspaceHistory(
  workspace: Workspace,
  version: number,
  raw: Uint8Array,
  key: CryptoKey,
) {
  const retired = new Map<number, Uint8Array>();
  if (workspace.history) {
    retired.set(version, raw);
  } else {
    for (let i = 0; i < version; i++) retired.set(i + 1, raw.subarray(32 * i, 32 * (i + 1)));
  }
  return sealKeyHistorySegment(
    key,
    {
      kind: "workspace",
      vaultId: workspace.id,
      keyVersion: version + 1,
      previous: workspace.history?.head ?? null,
    },
    retired,
  );
}

export async function encryptWorkspaceInvitation(
  raw: Uint8Array,
  id: string,
  invitationId: string,
  ...[secret, history]: [string, KeyHistorySegment?]
) {
  if (history && raw.length !== 32) throw new Error("招待コードが不正です");
  return seal(await aes(secret), raw, keyWrapAAD(id, `invite:${invitationId}`, history));
}
export async function openWorkspaceInvitation(
  encrypted: Envelope,
  id: string,
  invitationId: string,
  ...[secret, history]: [string, KeyHistorySegment?]
) {
  const raw = await open(
    await aes(secret),
    encrypted,
    keyWrapAAD(id, `invite:${invitationId}`, history),
  );
  const count = raw.length / 32;
  if (history ? count !== 1 : count < 1 || count > MAX_LEGACY_KEYS || !Number.isInteger(count)) {
    raw.fill(0);
    throw new Error("招待コードが不正です");
  }
  return raw;
}
