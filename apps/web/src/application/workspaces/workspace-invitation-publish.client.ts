import * as v from "valibot";
import { fetchKeyHistory } from "@/application/key-history.client";
import { api } from "@veylo/api-client";
import {
  decryptWorkspaceName,
  encode,
  encryptWorkspaceInvitation,
  openWorkspaceInvitation,
  previousWorkspaceNameKeys,
  type Unlocked,
  unlockWorkspaces,
  workspaceKeyBytes,
  wrapWorkspaceKey,
} from "@veylo/crypto";
import {
  type KeyBundle,
  requireValue,
  type Workspace,
  type WorkspaceRole,
  workspaceSchema,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import { publishWorkspace } from "./workspace-publication.client";

export async function publishWorkspaceInvitation(
  bundle: KeyBundle,
  keys: Unlocked,
  workspace: Workspace,
  role: WorkspaceRole,
) {
  const id = crypto.randomUUID();
  const token = encode(crypto.getRandomValues(new Uint8Array(32)));
  const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
  const raw = await workspaceKeyBytes(keys, bundle, workspace);
  try {
    const encryptedKey = await encryptWorkspaceInvitation(
      raw,
      workspace.id,
      id,
      secret,
      workspace.history,
    );
    await api.v1.workspaces.invitations.create(workspace.id, {
      id,
      token,
      encryptedKey,
      keyVersion: workspace.keyVersion ?? 1,
      role,
      historyDigest: workspace.history?.head.digest,
    });
    return `${id}.${token}.${secret}`;
  } finally {
    raw.fill(0);
  }
}

async function verifyCandidateWorkspace(params: {
  bundle: KeyBundle;
  keys: Unlocked;
  candidate: Workspace;
  loadHistory: Parameters<typeof unlockWorkspaces>[3];
}) {
  const { bundle, keys, candidate, loadHistory } = params;
  const candidateKeys = new Map(keys);
  try {
    await unlockWorkspaces(candidateKeys, bundle, [candidate], loadHistory);
    await decryptWorkspaceName(
      requireValue(candidateKeys.get(candidate.id)),
      candidate,
      previousWorkspaceNameKeys(candidateKeys, bundle, candidate),
    );
  } finally {
    candidateKeys.clear();
  }
}

export async function joinInvitedWorkspace(params: {
  invitation: { id: string; token: string; secret: string };
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  joined: (id: string) => boolean;
  assertScope: () => void;
}) {
  const {
    invitation: { id, token, secret },
    store,
    bundle,
    keys,
    joined,
    assertScope,
  } = params;
  const preview = await api.v1.workspaces.invitations.preview({ id, token });
  assertScope();
  const workspace = v.parse(workspaceSchema, preview);
  if (workspace.ownerId === bundle.id) {
    throw new Error(
      "これはあなたが所有するワークスペースの招待リンクです。別端末で開く場合は「パスキーで開く」からログインしてください",
    );
  }
  if (joined(workspace.id)) throw new Error("このワークスペースには既に参加しています");
  const membershipId = crypto.randomUUID();
  const raw = await openWorkspaceInvitation(
    preview.encryptedKey,
    workspace.id,
    id,
    secret,
    workspace.history,
  );
  try {
    const access = await wrapWorkspaceKey(
      bundle,
      keys,
      workspace.id,
      raw,
      workspace.history,
      membershipId,
    );
    const candidate = { ...workspace, membershipId, joinedKeyVersion: preview.keyVersion, access };
    const history = fetchKeyHistory(store, {
      kind: "workspace",
      page: (_, atOrBelow) =>
        api.v1.workspaces.invitations.history({
          id,
          token,
          keyVersion: preview.keyVersion,
          atOrBelow,
        }),
    });
    await verifyCandidateWorkspace({ bundle, keys, candidate, loadHistory: history.load });
    const remote = await publishWorkspace(candidate, assertScope, () =>
      api.v1.workspaces.join({
        id,
        token,
        membershipId,
        access,
        keyVersion: preview.keyVersion,
        historyDigest: workspace.history?.head.digest,
      }),
    );
    return { candidate, remote, history: history.used };
  } finally {
    raw.fill(0);
  }
}
