import * as v from "valibot";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { recoverRegisteredAttachment } from "@/application/attachments/registered-attachment.client";
import { commitDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  editPage,
  loadPage,
  mergePage,
  pageDeleted,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  add,
  backup,
  closeAccountStore,
  createWorkspace,
  copyHeldWorkspaceDraftsToPersonal,
  disconnect,
  renameWorkspace,
  removeWorkspaceMembers,
  rotateWorkspaceKeys,
  previewWorkspaceRosterChange,
  switchWorkspace,
  joinWorkspace,
  listHeldWorkspaceDrafts,
  lockVault,
  movePage,
  openVault,
  publishHeldWorkspaceDrafts,
  restore,
  save,
  updatePage,
  verifyWorkspaceDeviceCode,
  workspaceVerificationCode,
  workspaceAdmissionActions,
  syncNow,
  syncStatus,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import {
  createWorkspaceKeyGrants,
  acceptWorkspaceOffer,
  formatWorkspaceVerificationCode,
  decryptItem,
  decryptAttachment,
  encryptAttachment,
  encryptItem,
  encryptWorkspaceName,
  decryptWorkspaceName,
  unlockWorkspaces,
  newWorkspace,
  workspaceKeyBytes,
  encryptWorkspaceInvitation,
  encode,
  generateDeviceKeyPair,
  itemKey,
  generateRecoveryKey,
  rotateWorkspace,
  rotateWorkspaceForMembers,
  rotateVaultWithNewAccessKey,
  setupVault,
  signWorkspaceCheckpoint,
  workspaceCheckpointDigest,
  unlock,
  wrapWorkspaceKey,
} from "../packages/crypto/src/index";
import {
  WORKSPACE_GRANT_SUITE,
  backupSchema,
  keyBundleSchema,
  mutationSchema,
  syncFingerprint,
  syncStatusSchema,
  workspaceFingerprint,
  workspaceSchema,
  type EncryptedItem,
  type KeyBundle,
  type SyncEvent,
  type Workspace,
  type WorkspaceCheckpoint,
  type WorkspaceRole,
} from "../packages/shared/src/index";
import { type KeyHistorySegment } from "../packages/shared/src/key-history";
import { workspaceRotateSchema } from "../packages/shared/src/requests";
import { deleteAllAccountStores } from "../packages/storage/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { jsonBody, routeFetch, type FetchRouteHandler } from "./fixtures/http";
import { VirtualPasskeyAuthenticator } from "./fixtures/local-passkey";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, registerFixtureHooks, initial, mockApi } from "./vault.fixture";
const authenticator = new VirtualPasskeyAuthenticator();
vi.mock("@simplewebauthn/browser", () => ({
  startRegistration: vi.fn((input: Parameters<typeof authenticator.registerInput>[0]) =>
    authenticator.registerInput(input),
  ),
  startAuthentication: vi.fn((input: Parameters<typeof authenticator.authenticateInput>[0]) =>
    authenticator.authenticateInput(input),
  ),
}));
registerFixtureHooks();

function createWorkspaceSyncRoutes(
  workspace: Workspace,
  events: SyncEvent[],
): Record<string, FetchRouteHandler> {
  return {
    "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
    "/api/workspaces": () => Response.json([workspace]),
    "POST /api/sync": (_path, init) => {
      const { item, baseVersion } = v.parse(mutationSchema, jsonBody(init));
      const event = syncEvent(item, baseVersion + 1, events.length + 1);
      events.push(event);
      return Response.json(event);
    },
  };
}

function workspacePullFallback(workspace: Workspace, events: SyncEvent[]): FetchRouteHandler {
  return (path) => syncPullResponse(path, path.includes(workspace.id) ? events : []);
}

function workspaceKeyVersion(workspace: Workspace) {
  return workspace.keyVersion ?? 1;
}

function isGetRequest(init?: RequestInit) {
  return (init?.method ?? "GET") === "GET";
}

type EncryptedAttachment = Awaited<ReturnType<typeof encryptAttachment>>;

function isWorkspacePostCall([path, init]: [unknown, RequestInit?]) {
  return path === "/api/workspaces" && init?.method === "POST";
}

function isSyncOrFileCall([path]: [unknown, ...unknown[]]) {
  return typeof path === "string" && (path === "/api/sync" || path.startsWith("/api/files/"));
}

function isWorkspacePutCall(workspaceId: string, [path, init]: [unknown, RequestInit?]) {
  return path === `/api/workspaces/${workspaceId}` && init?.method === "PUT";
}

function createRotationHoldFetchMock(options: {
  current: Workspace;
  assetId: string;
  workspaceId: string;
  incoming: EncryptedItem;
}) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json([options.current]),
      [`GET /api/files/${options.assetId}`]: () => Response.json({}, { status: 404 }),
    },
    (path) =>
      syncPullResponse(
        path,
        path.includes(options.workspaceId) ? [syncEvent(options.incoming)] : [],
      ),
  );
}

function createRejoinedSyncFetchMock(oldAssetId: string, current: Workspace, events: SyncEvent[]) {
  return routeFetch(
    {
      ...createWorkspaceSyncRoutes(current, events),
      [`GET /api/files/${oldAssetId}`]: () => Response.json({}, { status: 404 }),
    },
    (path, init) => {
      if (path.startsWith("/api/files/") && init?.method === "PUT") {
        return Response.json({ ok: true });
      }
      return workspacePullFallback(current, events)(path, init);
    },
  );
}

function createAttachmentRecoveryFetchMock(options: {
  rowId: string;
  replacement: EncryptedAttachment;
  current: Workspace;
  getRegistered: () => EncryptedAttachment;
  shouldChangeDuringFetch: () => boolean;
}) {
  return routeFetch(
    {
      ...createWorkspaceSyncRoutes(options.current, []),
      [`PUT /api/files/${options.rowId}`]: () =>
        Response.json({ error: "IMMUTABLE_FILE" }, { status: 409 }),
      [`GET /api/files/${options.rowId}`]: async () => {
        if (options.shouldChangeDuringFetch()) {
          await currentDb().attachments.update(options.rowId, { asset: options.replacement });
        }
        return Response.json(options.getRegistered());
      },
    },
    workspacePullFallback(options.current, []),
  );
}

async function roundTripBackupAndRestore(workspaceId: string) {
  const { text } = await backup(initial.recoveryKey);
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  await restore(text, initial.recoveryKey);
  await switchWorkspace(workspaceId);
}

function createHistoricalAttachmentFetchMock(options: {
  registeredId: string;
  serverAsset: EncryptedAttachment;
  current: Workspace;
  events: SyncEvent[];
  uploaded: string[];
}) {
  return routeFetch(
    {
      ...createWorkspaceSyncRoutes(options.current, options.events),
      [`GET /api/files/${options.registeredId}`]: () => Response.json(options.serverAsset),
    },
    (path, init) => {
      if (path.startsWith("/api/files/")) {
        if (init?.method === "PUT") {
          options.uploaded.push(path);
          return Response.json({ ok: true });
        }
        return Response.json({}, { status: 404 });
      }
      return workspacePullFallback(options.current, options.events)(path, init);
    },
  );
}

function createIntermediateAttachmentFetchMock(options: {
  assetId: string;
  current: Workspace;
  events: SyncEvent[];
  uploaded: string[];
  getServerAsset: () => EncryptedAttachment;
}) {
  return routeFetch(
    {
      ...createWorkspaceSyncRoutes(options.current, options.events),
      [`PUT /api/files/${options.assetId}`]: (path) => {
        options.uploaded.push(path);
        return Response.json({ error: "IMMUTABLE_FILE" }, { status: 409 });
      },
      [`GET /api/files/${options.assetId}`]: () => Response.json(options.getServerAsset()),
    },
    workspacePullFallback(options.current, options.events),
  );
}

async function setupIntermediateAttachmentScenario() {
  const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
  const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  const oldKey = requireValue(initial.keys.get(workspace.id));
  const bytes = new Uint8Array([1, 2]);
  const asset = await encryptAttachment(oldKey, workspace.id, 1, bytes);
  const row = { id: asset.id, asset, uploaded: 0 };
  const page = {
    ...createItem(),
    blocks: [{ type: "paragraph", content: `veylo-file:${asset.id}` }],
  };
  const intermediate = await rotateWorkspace(initial.bundle, initial.keys, workspace);
  await unlockWorkspaces(initial.keys, initial.bundle, [intermediate]);
  const intermediateKey = requireValue(initial.keys.get(workspace.id));
  const registered = await encryptAttachment(intermediateKey, workspace.id, 2, bytes, asset.id);
  const current = await rotateWorkspace(initial.bundle, initial.keys, intermediate);
  await unlockWorkspaces(initial.keys, initial.bundle, [current]);
  const currentKey = requireValue(initial.keys.get(workspace.id));
  await currentDb().meta.put({ key: "workspaces", value: [current] });
  await currentDb().save(await encryptItem(oldKey, workspace.id, 1, page.id, page));
  await currentDb().attachments.put(row);
  await switchWorkspace(workspace.id);

  const { text } = await backup(initial.recoveryKey);
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  await restore(text, initial.recoveryKey);
  await switchWorkspace(workspace.id);
  expect(await currentDb().attachments.get(asset.id)).toStrictEqual(row);

  const fresh = createItem();
  await save(fresh);
  const events: SyncEvent[] = [];
  const uploaded: string[] = [];
  let serverAsset = registered;
  vi.stubGlobal(
    "fetch",
    createIntermediateAttachmentFetchMock({
      assetId: asset.id,
      current,
      events,
      uploaded,
      getServerAsset: () => serverAsset,
    }),
  );
  useVault.setState({ session: testSession() });
  const invalidAssets = [
    await encryptAttachment(intermediateKey, workspace.id, 2, new Uint8Array([1, 3]), asset.id),
    await encryptAttachment(intermediateKey, workspace.id, 2, bytes),
    { ...registered, vaultId: crypto.randomUUID() },
    await encryptAttachment(currentKey, workspace.id, 4, bytes, asset.id),
  ];
  return {
    workspace,
    asset,
    row,
    page,
    fresh,
    registered,
    events,
    uploaded,
    invalidAssets,
    setServerAsset: (next: EncryptedAttachment) => {
      serverAsset = next;
    },
  };
}

function createLostWorkspaceCreationFetchMock(
  outcome: "committed" | "uncommitted" | "disconnected",
  onAttempted: (attempted: v.InferOutput<typeof workspaceSchema>) => void,
) {
  let attempted: v.InferOutput<typeof workspaceSchema> | undefined;
  return routeFetch({
    "POST /api/workspaces": async (_path, init) => {
      attempted = v.parse(workspaceSchema, jsonBody(init));
      onAttempted(attempted);
      if (outcome === "disconnected") await disconnect();
      if (outcome === "committed") throw new DOMException("response timed out", "TimeoutError");
      throw new TypeError("response lost");
    },
    "GET /api/workspaces": () =>
      Response.json(outcome !== "uncommitted" && attempted ? [attempted] : []),
    "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
  });
}

function createDowngradedViewerFetchMock(workspace: Workspace, event: SyncEvent) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json([{ ...workspace, role: "viewer" }]),
    },
    () => Response.json({ events: [event], cursor: 2, more: false }),
  );
}

function createWorkspaceMetadataFetchMock(getRemote: () => Workspace[]) {
  return routeFetch({
    "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
    "/api/workspaces": () => Response.json(getRemote()),
  });
}

function createSegmentedInviteFetchMock(options: {
  preview: unknown;
  predecessor: KeyHistorySegment;
  isInterrupted: () => boolean;
  onJoin: (body: unknown) => void;
}) {
  return routeFetch({
    "/api/workspaces/invitations/preview": () => Response.json(options.preview),
    "/api/workspaces/invitations/history": () => {
      if (options.isInterrupted()) throw new TypeError("history transfer interrupted");
      return Response.json([options.predecessor]);
    },
    "/api/workspaces/join": (_path, init) => {
      options.onJoin(jsonBody(init));
      return Response.json({ ok: true });
    },
    "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
    "/api/workspaces": async () =>
      Response.json((await currentDb().meta.get("workspaces"))?.value ?? []),
  });
}

function createPersonalRenameFetchMock(personalId: string, putMetadata: unknown[]) {
  let serverMetadata: unknown = null;
  return routeFetch({
    [`PUT /api/workspaces/${personalId}`]: (_path, init) => {
      const body = v.parse(v.object({ metadata: v.unknown() }), jsonBody(init));
      serverMetadata = body.metadata;
      putMetadata.push(body.metadata);
      return Response.json({ ok: true });
    },
    "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
    "/api/workspaces": () =>
      Response.json([{ id: personalId, ownerId: initial.bundle.id, metadata: serverMetadata }]),
  });
}

function spyFailWorkspaceCachePut(db: ReturnType<typeof currentDb>) {
  const originalPut = db.meta.put.bind(db.meta);
  return vi.spyOn(db.meta, "put").mockImplementation((entry) => {
    if (entry.key === "workspaces") throw new Error("cached workspace write failed");
    return originalPut(entry);
  });
}

function mockRollbackRenameApi(
  notesId: string,
  workspaceRef: { current: Workspace },
  sent: string[],
) {
  return mockApi((path, body, method) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    if (path === "/api/workspaces") return [workspaceRef.current];
    if (path.startsWith("/api/sync?")) return { events: [], cursor: 0, more: false };
    if (path === `/api/workspaces/${notesId}` && method === "PUT") {
      workspaceRef.current = v.parse(workspaceSchema, {
        ...workspaceRef.current,
        metadata: body?.metadata,
      });
      sent.push(path);
    }
    return {};
  });
}

function mockRotatedRenameApi(options: {
  notesId: string;
  bundle: KeyBundle;
  workspaceRef: { current: Workspace };
  keyVersions: unknown[];
}) {
  return mockApi((path, body, method) => {
    if (path === "/api/keys") return { bundle: options.bundle, version: 1 };
    if (path === "/api/workspaces") return [options.workspaceRef.current];
    if (path.startsWith("/api/sync?")) return { events: [], cursor: 0, more: false };
    if (path === `/api/workspaces/${options.notesId}` && method === "PUT") {
      options.keyVersions.push(body?.keyVersion);
      options.workspaceRef.current = v.parse(workspaceSchema, {
        ...options.workspaceRef.current,
        metadata: body?.metadata,
      });
    }
    return {};
  });
}

function createHeldDraftsFetchMock(options: {
  rejoined: Workspace;
  registeredFiles: Map<string, EncryptedAttachment>;
  concurrentAsset: EncryptedAttachment;
  newer: EncryptedItem;
  publishedEvents: SyncEvent[];
  uploadedFiles: string[];
  isRevoked: () => boolean;
}) {
  let editDuringRecovery = true;
  return routeFetch(
    {
      ...createWorkspaceSyncRoutes(options.rejoined, options.publishedEvents),
      "/api/workspaces": () => Response.json(options.isRevoked() ? [] : [options.rejoined]),
    },
    async (path, init) => {
      if (path.startsWith("/api/files/") && init?.method === "PUT") {
        options.uploadedFiles.push(path);
        return Response.json({ error: "IMMUTABLE_FILE" }, { status: 409 });
      }
      if (path.startsWith("/api/files/")) {
        const registered = options.registeredFiles.get(path);
        if (registered) return Response.json(registered);
        if (options.uploadedFiles.includes(path)) return Response.json(options.concurrentAsset);
        if (editDuringRecovery) {
          editDuringRecovery = false;
          await currentDb().save(options.newer);
        }
        return Response.json({}, { status: 404 });
      }
      return workspacePullFallback(options.rejoined, options.publishedEvents)(path, init);
    },
  );
}

interface DistributedRotationState {
  created: Workspace;
  ownerDeviceId: string;
  ownerMembershipId: string;
  memberUserId: string;
  membershipB: string;
  membershipC: string;
  ownRecipient: Record<string, unknown>;
  recipientB: Record<string, unknown>;
  secondMemberDevice: Awaited<ReturnType<typeof generateDeviceKeyPair>>;
  postedRotations: v.InferOutput<typeof workspaceRotateSchema>[];
  failOnce: boolean;
  loseAck: boolean;
  removed: boolean;
  memberBActive: boolean;
  secondDeviceActive: boolean;
  memberRole: WorkspaceRole;
  conflictOnce: boolean;
  presentedMembershipB: string;
  ownerGrant: unknown;
  substituteGrant: unknown;
  segments: Map<number, unknown>;
  remoteList: Workspace[];
}

function createDistributedRotationFetchMock(state: DistributedRotationState) {
  const markRemoved = (ids: string[]) => {
    state.removed = true;
    if (ids.includes(state.membershipB)) state.memberBActive = false;
  };
  const grantResponse = () => Response.json({ grant: state.substituteGrant ?? state.ownerGrant });
  const routeResponses = new Map<string, () => Response>([
    ["GET /api/workspaces", () => Response.json(state.remoteList)],
    ["GET /api/workspaces/recovery", () => Response.json([])],
    ["GET /api/keys", () => Response.json({ bundle: initial.bundle, version: 1 })],
    [
      `GET /api/workspaces/${state.created.id}/members`,
      () =>
        Response.json([
          ...(state.memberBActive
            ? [
                {
                  id: state.presentedMembershipB,
                  userId: state.memberUserId,
                  role: state.memberRole,
                },
              ]
            : []),
          ...(state.removed
            ? []
            : [{ id: state.membershipC, userId: crypto.randomUUID(), role: "viewer" }]),
        ]),
    ],
    [
      `GET /api/workspaces/${state.created.id}/recipients`,
      () =>
        Response.json([
          state.ownRecipient,
          ...(state.memberBActive
            ? [
                {
                  ...state.recipientB,
                  membershipId: state.presentedMembershipB,
                  role: state.memberRole,
                },
              ]
            : []),
          ...(state.memberBActive && state.secondDeviceActive
            ? [
                {
                  ...state.recipientB,
                  membershipId: state.presentedMembershipB,
                  role: state.memberRole,
                  deviceId: state.secondMemberDevice.deviceId,
                  keyFingerprint: state.secondMemberDevice.fingerprint,
                  signPublicKey: state.secondMemberDevice.signPublicKey,
                  encryptPublicKey: state.secondMemberDevice.encryptPublicKey,
                },
              ]
            : []),
        ]),
    ],
    [
      `POST /api/workspaces/${state.created.id}/grant/options`,
      () => Response.json({ challenge: "wg", deviceId: state.ownerDeviceId }),
    ],
    [`POST /api/workspaces/${state.created.id}/grant`, grantResponse],
    [
      "POST /api/auth/reauth/options",
      () =>
        Response.json({
          challenge: encode(crypto.getRandomValues(new Uint8Array(16))),
          deviceId: state.ownerDeviceId,
        }),
    ],
    ["POST /api/auth/reauth/verify", () => Response.json({ ok: true })],
  ]);

  const rotateResponse = (init?: RequestInit) => {
    const body = v.parse(workspaceRotateSchema, jsonBody(init));
    state.postedRotations.push(body);
    if (state.failOnce) {
      state.failOnce = false;
      return Response.json({ error: "TIMEOUT" }, { status: 500 });
    }
    if (state.conflictOnce) {
      state.conflictOnce = false;
      return Response.json({ error: "KEY_CONFLICT" }, { status: 409 });
    }
    markRemoved(body.removedMembershipIds);
    const signedMember = body.checkpoint.members.find(
      ({ membershipId }) => membershipId === state.membershipB,
    );
    if (signedMember) state.memberRole = signedMember.role;
    state.segments.set(body.history.head.keyVersion, body.history);
    state.ownerGrant = {
      ...body.grants.find((g) => g.targetDeviceId === state.ownerDeviceId),
      checkpoint: body.checkpoint,
    };
    state.remoteList = [
      {
        ...state.created,
        keyVersion: body.baseVersion + 1,
        rotationPending: false,
        access: undefined,
        grantRequired: true,
        membershipId: state.ownerMembershipId,
        role: "editor",
        metadata: body.metadata,
        history: body.history,
      },
    ];
    if (state.loseAck) return Response.json({ error: "TIMEOUT" }, { status: 500 });
    return Response.json({ ok: true, replayed: false });
  };

  return vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (url === `/api/workspaces/${state.created.id}/rotate`) return rotateResponse(init);
    if (url.startsWith("/api/sync")) return Response.json({ events: [], cursor: 0, more: false });
    if (url.startsWith(`/api/workspaces/${state.created.id}/history/`)) {
      return Response.json([state.segments.get(Number(url.split("/").at(-1)))]);
    }
    return routeResponses.get(`${method} ${url}`)?.() ?? Response.json({ ok: true });
  });
}

interface MemberGrantFetchState {
  workspaceId: string;
  memberDeviceId: string;
  memberEntry: Workspace;
  grant: Awaited<ReturnType<typeof createWorkspaceKeyGrants>>[number];
  returnBadGrant: boolean;
  publishHistory: boolean;
  missedHistory: Map<number, KeyHistorySegment>;
  checkpoints: Map<number, WorkspaceCheckpoint>;
  sharedPulls: string[];
}

function createMemberGrantFetchMock(state: MemberGrantFetchState) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json([state.memberEntry]),
      [`/api/workspaces/${state.workspaceId}/grant/options`]: () =>
        Response.json({ challenge: "wg", deviceId: state.memberDeviceId }),
      [`/api/workspaces/${state.workspaceId}/grant`]: () =>
        Response.json({
          grant: state.returnBadGrant ? { ...state.grant, signature: "A".repeat(86) } : state.grant,
        }),
      "/api/sync": (url) => {
        if (new URL(url, location.origin).searchParams.get("workspace") === state.workspaceId) {
          state.sharedPulls.push(url);
        }
        return Response.json({ events: [], cursor: 0, more: false });
      },
    },
    (url) => {
      if (url.startsWith(`/api/workspaces/${state.workspaceId}/history/`)) {
        return Response.json(state.publishHistory ? [...state.missedHistory.values()] : []);
      }
      if (url.startsWith(`/api/workspaces/${state.workspaceId}/checkpoints/`)) {
        return Response.json(state.checkpoints.get(Number(url.split("/").at(-1))));
      }
      return Response.json({ ok: true });
    },
  );
}

async function createGrantAndZeroKey(input: Parameters<typeof createWorkspaceKeyGrants>[0]) {
  try {
    const [grant] = await createWorkspaceKeyGrants(input);
    return grant;
  } finally {
    input.workspaceKeyBytes.fill(0);
  }
}

it.for([
  {
    phase: "rotation pending",
    expectsAttachmentCheck: false,
    resolveCurrent: async (workspace: Workspace) => ({ ...workspace, rotationPending: true }),
  },
  {
    phase: "rejoined",
    expectsAttachmentCheck: true,
    resolveCurrent: async (workspace: Workspace) =>
      rotateWorkspace(initial.bundle, initial.keys, workspace),
  },
])(
  "keeps queued pages and attachments local while $phase",
  async ({ resolveCurrent, expectsAttachmentCheck }) => {
    const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
    const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
    await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
    const current = await resolveCurrent(workspace);
    await currentDb().meta.put({ key: "workspaces", value: [workspace] });
    await switchWorkspace(workspace.id);
    const key = requireValue(initial.keys.get(workspace.id));
    const page = { ...createItem(), title: "Private draft" };
    await save(page);
    const queuedPage = requireValue(await currentDb().items.get(page.id)).item;
    const remote = loadPage(await decryptItem(key, queuedPage), queuedPage.revisionId);
    prepareBody(remote);
    editPage(remote, { ...readPage(remote), tags: ["remote"] });
    const currentKeys = new Map(initial.keys);
    await unlockWorkspaces(currentKeys, initial.bundle, [current]);
    const incoming = await encryptItem(
      requireValue(currentKeys.get(workspace.id)),
      workspace.id,
      workspaceKeyVersion(current),
      page.id,
      snapshotPage(remote),
    );
    remote.doc.destroy();
    const asset = await encryptAttachment(key, workspace.id, 1, new Uint8Array([41, 42]));
    const row = { id: asset.id, asset, uploaded: 0 };
    await currentDb().attachments.put(row);
    const fetch = createRotationHoldFetchMock({
      current,
      assetId: asset.id,
      workspaceId: workspace.id,
      incoming,
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });
    await syncNow();
    expect(useVault.getState().workspaces.find(({ id }) => id === workspace.id)).toMatchObject(
      current,
    );
    const queue = await currentDb().queueByVault(workspace.id);
    expect(queue.map(({ item }) => [item.revisionId, item.keyVersion])).toStrictEqual([
      [queuedPage.revisionId, queuedPage.keyVersion],
    ]);
    expect((await currentDb().conflicts.get(page.id))?.remote.revisionId).toBe(incoming.revisionId);
    expect(await currentDb().attachments.get(asset.id)).toStrictEqual(row);
    expect(fetch.mock.calls.map(([path]) => path)).not.toContain("/api/sync");
    const attachmentCalls = fetch.mock.calls.filter(([path]) => path === `/api/files/${asset.id}`);
    expect(attachmentCalls.length > 0).toBe(expectsAttachmentCheck);
    expect(attachmentCalls.every(([, init]) => isGetRequest(init))).toBe(true);
  },
);
const draftLink = (id: string) => ({ type: "link", href: `#page=${id}`, content: "page" });

it("syncs unrelated current drafts while preserving a rejoined member's old drafts", async () => {
  const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
  const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  const current = await rotateWorkspace(initial.bundle, initial.keys, workspace);
  await currentDb().meta.put({ key: "workspaces", value: [workspace] });
  await switchWorkspace(workspace.id);
  const old = { ...createItem(), title: "Old draft" };
  await save(old);
  const oldAsset = await encryptAttachment(
    requireValue(initial.keys.get(workspace.id)),
    workspace.id,
    1,
    new Uint8Array([1]),
  );
  await currentDb().attachments.put({ id: oldAsset.id, asset: oldAsset, uploaded: 0 });
  const events: SyncEvent[] = [];
  const fetch = createRejoinedSyncFetchMock(oldAsset.id, current, events);
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await syncNow();
  const fresh = { ...createItem(), title: "New draft" };
  await save(fresh);
  await updatePage(old.id, { title: "Still held" });
  const currentKeys = new Map(initial.keys);
  await unlockWorkspaces(currentKeys, initial.bundle, [current]);
  const newAsset = await encryptAttachment(
    requireValue(currentKeys.get(workspace.id)),
    workspace.id,
    current.keyVersion,
    new Uint8Array([2]),
  );
  await currentDb().attachments.put({ id: newAsset.id, asset: newAsset, uploaded: 0 });
  await syncNow();
  expect(events.map(({ item }) => item.id)).toStrictEqual([fresh.id]);
  expect((await currentDb().queueByVault(workspace.id)).map(({ item }) => item.id)).toStrictEqual([
    old.id,
  ]);
  expect((await currentDb().attachments.get(oldAsset.id))?.uploaded).toBe(0);
  expect((await currentDb().attachments.get(newAsset.id))?.uploaded).toBe(1);
});

it("keeps pending attachments when the registered contents differ or the local row changes during recovery", async () => {
  const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
  const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  const oldKey = requireValue(initial.keys.get(workspace.id));
  const bytes = new Uint8Array([1, 2]);
  const asset = await encryptAttachment(oldKey, workspace.id, 1, bytes);
  const row = { id: asset.id, asset, uploaded: 0 };
  const current = await rotateWorkspace(initial.bundle, initial.keys, workspace);
  await unlockWorkspaces(initial.keys, initial.bundle, [current]);
  const key = requireValue(initial.keys.get(workspace.id));
  await currentDb().meta.put({ key: "workspaces", value: [current] });
  await currentDb().attachments.put(row);
  await switchWorkspace(workspace.id);
  const replacement = await encryptAttachment(oldKey, workspace.id, 1, bytes, row.id);
  const different = await encryptAttachment(key, workspace.id, 2, new Uint8Array([1, 3]), row.id);
  let registered = different;
  let changeDuringFetch = false;
  vi.stubGlobal(
    "fetch",
    createAttachmentRecoveryFetchMock({
      rowId: row.id,
      replacement,
      current,
      getRegistered: () => registered,
      shouldChangeDuringFetch: () => changeDuringFetch,
    }),
  );
  useVault.setState({ session: testSession() });
  await expect(publishHeldWorkspaceDrafts(workspace.id)).rejects.toThrow("添付データの差し替え");
  expect(await currentDb().attachments.get(row.id)).toStrictEqual(row);
  const currentAsset = await encryptAttachment(key, workspace.id, 2, bytes, row.id);
  for (const other of [
    replacement,
    await encryptAttachment(key, workspace.id, 2, bytes),
    { ...currentAsset, vaultId: crypto.randomUUID() },
  ]) {
    registered = other;
    await expect(syncNow()).rejects.toThrow("添付データの差し替え");
    expect(await currentDb().attachments.get(row.id)).toStrictEqual(row);
  }
  registered = currentAsset;
  changeDuringFetch = true;
  await expect(syncNow()).rejects.toThrow("添付が更新されました");
  expect(await currentDb().attachments.get(row.id)).toStrictEqual({ ...row, asset: replacement });

  changeDuringFetch = false;
  registered = different;
  const pending = { ...row, asset: currentAsset };
  await currentDb().attachments.put(pending);
  await expect(syncNow()).rejects.toMatchObject({ status: 409 });
  expect(await currentDb().attachments.get(row.id)).toStrictEqual(pending);
});

it.for([
  {
    source: "lost acknowledgement",
    registeredUploaded: 0 as const,
    afterSwitch: async () => {},
    buildServerAsset: async (_workspaceId: string, registered: EncryptedAttachment) => registered,
  },
  {
    source: "restored backup",
    registeredUploaded: 1 as const,
    afterSwitch: (workspaceId: string) => roundTripBackupAndRestore(workspaceId),
    buildServerAsset: async (_workspaceId: string, registered: EncryptedAttachment) => registered,
  },
  {
    source: "another device re-encrypted the file",
    registeredUploaded: 0 as const,
    afterSwitch: (workspaceId: string) => roundTripBackupAndRestore(workspaceId),
    buildServerAsset: async (workspaceId: string, registered: EncryptedAttachment) =>
      encryptAttachment(
        requireValue(initial.keys.get(workspaceId)),
        workspaceId,
        2,
        new Uint8Array([1]),
        registered.id,
      ),
  },
])(
  "recovers registered historical attachments after $source without publishing unregistered ones",
  async ({ registeredUploaded, afterSwitch, buildServerAsset }) => {
    const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
    const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
    await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
    const oldKey = requireValue(initial.keys.get(workspace.id));
    const registered = await encryptAttachment(oldKey, workspace.id, 1, new Uint8Array([1]));
    const unregistered = await encryptAttachment(oldKey, workspace.id, 1, new Uint8Array([2]));
    const page = {
      ...createItem(),
      blocks: [{ type: "paragraph", content: `veylo-file:${registered.id}` }],
    };
    const confirmed = await encryptItem(oldKey, workspace.id, 1, page.id, page);
    const current = await rotateWorkspace(initial.bundle, initial.keys, workspace);
    await currentDb().meta.put({ key: "workspaces", value: [current] });
    await currentDb().apply(syncEvent(confirmed));
    await currentDb().attachments.bulkPut([
      { id: registered.id, asset: registered, uploaded: registeredUploaded },
      { id: unregistered.id, asset: unregistered, uploaded: 0 },
    ]);
    await switchWorkspace(workspace.id);
    await afterSwitch(workspace.id);
    await unlockWorkspaces(initial.keys, initial.bundle, [current]);
    const serverAsset = await buildServerAsset(workspace.id, registered);
    expect((await currentDb().attachments.get(registered.id))?.uploaded).toBe(0);

    await updatePage(page.id, { title: "Current edit" });
    const held = {
      ...createItem(),
      blocks: [{ type: "paragraph", content: `veylo-file:${unregistered.id}` }],
    };
    const fresh = createItem();
    await save(held);
    await save(fresh);
    const events = [syncEvent(confirmed)];
    const uploaded: string[] = [];
    const fetch = createHistoricalAttachmentFetchMock({
      registeredId: registered.id,
      serverAsset,
      current,
      events,
      uploaded,
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });
    await syncNow();
    expect(
      events
        .slice(1)
        .map(({ item }) => item.id)
        .toSorted(),
    ).toStrictEqual([page.id, fresh.id].toSorted());
    expect((await currentDb().queueByVault(workspace.id)).map(({ item }) => item.id)).toStrictEqual(
      [held.id],
    );
    expect(await currentDb().attachments.get(registered.id)).toStrictEqual({
      id: registered.id,
      asset: serverAsset,
      uploaded: 1,
    });
    expect(await currentDb().attachments.get(unregistered.id)).toStrictEqual({
      id: unregistered.id,
      asset: unregistered,
      uploaded: 0,
    });
    expect(uploaded).toStrictEqual([]);
  },
);

it("recovers intermediate-generation attachments from a restored backup via automatic recovery", async () => {
  const {
    workspace,
    asset,
    row,
    page,
    fresh,
    registered,
    events,
    uploaded,
    invalidAssets,
    setServerAsset,
  } = await setupIntermediateAttachmentScenario();

  for (const invalid of invalidAssets) {
    setServerAsset(invalid);
    await expect(syncNow()).rejects.toThrow("添付データの差し替え");
    expect(await currentDb().attachments.get(asset.id)).toStrictEqual(row);
  }
  setServerAsset(registered);
  const missingKey = new Map(initial.keys);
  missingKey.delete(`${workspace.id}:2`);
  await expect(recoverRegisteredAttachment(missingKey, row, 3)).rejects.toThrow(
    "鍵の更新が必要です",
  );
  expect(await currentDb().attachments.get(asset.id)).toStrictEqual(row);

  await syncNow();
  expect(await currentDb().attachments.get(asset.id)).toStrictEqual({
    id: asset.id,
    asset: registered,
    uploaded: 1,
  });
  expect(uploaded).toStrictEqual([]);
  expect(events.map(({ item }) => item.id)).toStrictEqual([fresh.id]);
  expect((await currentDb().queueByVault(workspace.id)).map(({ item }) => item.id)).toStrictEqual([
    page.id,
  ]);
});

it("recovers intermediate-generation attachments from a restored backup via manual recovery", async () => {
  const {
    workspace,
    asset,
    row,
    page,
    fresh,
    registered,
    events,
    uploaded,
    invalidAssets,
    setServerAsset,
  } = await setupIntermediateAttachmentScenario();

  for (const invalid of invalidAssets) {
    setServerAsset(invalid);
    await expect(publishHeldWorkspaceDrafts(workspace.id)).rejects.toThrow("添付データの差し替え");
    expect(await currentDb().attachments.get(asset.id)).toStrictEqual(row);
  }
  setServerAsset(registered);
  const missingKey = new Map(initial.keys);
  missingKey.delete(`${workspace.id}:2`);
  await expect(recoverRegisteredAttachment(missingKey, row, 3)).rejects.toThrow(
    "鍵の更新が必要です",
  );
  expect(await currentDb().attachments.get(asset.id)).toStrictEqual(row);

  expect(await publishHeldWorkspaceDrafts(workspace.id)).toStrictEqual({
    publishedPages: 1,
    publishedAttachments: 1,
  });
  await syncNow();
  expect(await currentDb().attachments.get(asset.id)).toStrictEqual({
    id: asset.id,
    asset: registered,
    uploaded: 1,
  });
  expect(uploaded).toStrictEqual([]);
  expect(events.map(({ item }) => item.id).toSorted()).toStrictEqual(
    [page.id, fresh.id].toSorted(),
  );
  expect((await currentDb().queueByVault(workspace.id)).map(({ item }) => item.id)).toStrictEqual(
    [],
  );
});

it("preserves rejoined draft provenance across an authenticated backup and clean restore", async () => {
  const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
  const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  const current = await rotateWorkspace(initial.bundle, initial.keys, workspace);
  await currentDb().meta.put({ key: "workspaces", value: [workspace] });
  await switchWorkspace(workspace.id);
  const old = { ...createItem(), title: "Old offline draft" };
  await save(old);
  const events: SyncEvent[] = [];
  const fetch = routeFetch(
    createWorkspaceSyncRoutes(current, events),
    workspacePullFallback(current, events),
  );
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await syncNow();
  await updatePage(old.id, { title: "Edited after rejoining" });
  const queued = requireValue((await currentDb().queueByVault(workspace.id))[0]);
  expect(queued.item.keyVersion).toBe(current.keyVersion);
  expect((await currentDb().revisions.get(queued.id))?.draftKeyVersion).toBe(1);
  const { text } = await backup(initial.recoveryKey);
  const data = v.parse(backupSchema, JSON.parse(text));
  expect(data.pendingPages?.find(({ id }) => id === queued.id)?.draftKeyVersion).toBe(1);

  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  await restore(text, initial.recoveryKey);
  await switchWorkspace(workspace.id);
  expect((await currentDb().revisions.get(queued.id))?.draftKeyVersion).toBe(1);
  expect(await currentDb().revisions.where("itemId").equals(old.id).count()).toBe(1);
  await updatePage(old.id, { title: "Edited on the restored device" });
  const fresh = { ...createItem(), title: "New device draft" };
  await save(fresh);
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(events.map(({ item }) => item.id)).toStrictEqual([fresh.id]);
  expect((await currentDb().queueByVault(workspace.id)).map(({ item }) => item.id)).toStrictEqual([
    old.id,
  ]);
});

it("only opens a workspace confirmed after a lost creation response: committed", async () => {
  let attempted: v.InferOutput<typeof workspaceSchema> | undefined;
  const fetch = createLostWorkspaceCreationFetchMock("committed", (next) => {
    attempted = next;
  });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await createWorkspace("Confirmed team");
  expect(useVault.getState().workspaceId).toBe(requireValue(attempted).id);
  expect(fetch.mock.calls.filter(isWorkspacePostCall)).toHaveLength(1);
});

it.for([
  { outcome: "uncommitted" as const, expectedError: "response lost" },
  { outcome: "disconnected" as const, expectedError: "クラウドセッションが切り替わりました" },
])(
  "only opens a workspace confirmed after a lost creation response: $outcome",
  async ({ outcome, expectedError }) => {
    const personal = useVault.getState().workspaceId;
    const fetch = createLostWorkspaceCreationFetchMock(outcome, () => undefined);
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });
    await expect(createWorkspace("Unconfirmed team")).rejects.toThrow(expectedError);
    expect(useVault.getState().workspaceId).toBe(personal);
    expect(useVault.getState().workspaces.map((w) => w.id)).toStrictEqual([personal]);
    expect(fetch.mock.calls.filter(isWorkspacePostCall)).toHaveLength(1);
  },
);
it("downloads the confirmed version after a downgrade while preserving the unsent edit", async () => {
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Team");
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  await currentDb().meta.put({ key: "workspaces", value: [{ ...workspace, role: "editor" }] });
  const page = { ...createItem(), title: "Confirmed" };
  const key = requireValue(initial.keys.get(workspace.id));
  const confirmed = await encryptItem(key, workspace.id, 1, page.id, page);
  await currentDb().apply({
    item: confirmed,
    mutationId: confirmed.revisionId,
    version: 1,
    cursor: 1,
  });
  await switchWorkspace(workspace.id);
  await updatePage(page.id, { title: "Unsent edit" });
  const queued = await currentDb().queue.toArray();
  expect(queued).toHaveLength(1);
  const latest = await encryptItem(key, workspace.id, 1, page.id, {
    ...page,
    title: "Latest remote",
  });
  const event = { item: latest, mutationId: latest.revisionId, version: 2, cursor: 2 };
  const fetch = createDowngradedViewerFetchMock(workspace, event);
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(useVault.getState().items[0]?.title).toBe("Latest remote");
  expect(await currentDb().queue.toArray()).toStrictEqual(queued);
  expect(fetch.mock.calls.some(isSyncOrFileCall)).toBe(false);
  await expect(async () => updatePage(page.id, { title: "Another edit" })).rejects.toThrow(
    "閲覧のみ",
  );
});
it("returns to personal notes when the last shared workspace has an unreadable note", async () => {
  const personal = requireValue(useVault.getState().workspaceId);
  const item = { ...createItem(), title: "Personal notes" };
  await save(item);
  const broken = await newWorkspace(initial.bundle, initial.keys, "Broken team");
  const healthy = await newWorkspace(initial.bundle, initial.keys, "Healthy team");
  await currentDb().meta.put({ key: "workspaces", value: [broken, healthy] });
  await switchWorkspace(broken.id);
  await save({ ...createItem(), id: "00000000-0000-4000-8000-000000000001" });
  const unreadable = { ...createItem(), id: "ffffffff-ffff-4fff-8fff-ffffffffffff" };
  const badItem = await encryptItem(
    requireValue(initial.keys.get(personal)),
    broken.id,
    1,
    unreadable.id,
    unreadable,
  );
  await currentDb().apply({
    item: badItem,
    mutationId: badItem.revisionId,
    version: 1,
    cursor: 1,
  });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState()).toMatchObject({
    phase: "open",
    workspaceId: personal,
    items: [item],
    selected: item.id,
  });
  expect(useVault.getState().error).toContain("個人ワークスペースを開きました");
  expect(useVault.getState().workspaces.find((w) => w.id === broken.id)?.name).toBe("Broken team");
  expect((await currentDb().meta.get("workspaceId"))?.value).toBe(personal);
  expect((await currentDb().items.get(badItem.id))?.item).toStrictEqual(badItem);
  expect((await currentDb().revisions.get(badItem.revisionId))?.item).toStrictEqual(badItem);
  expect(await currentDb().queue.where("item.id").equals(badItem.id).count()).toBe(0);
  await updatePage(item.id, { title: "Still editable" });
  expect((await currentDb().items.get(item.id))?.item.vaultId).toBe(personal);
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState()).toMatchObject({
    workspaceId: personal,
    items: [{ ...item, title: "Still editable" }],
    error: "",
  });
  await switchWorkspace(healthy.id);
  const sharedItem = { ...createItem(), title: "Healthy shared notes" };
  await save(sharedItem);
  expect(useVault.getState().items).toStrictEqual([sharedItem]);
  await switchWorkspace(personal);
  expect(useVault.getState().items).toStrictEqual([{ ...item, title: "Still editable" }]);
});
it("stays locked and clears shared notes when the personal fallback also cannot be read", async () => {
  const personal = requireValue(useVault.getState().workspaceId);
  const item = createItem();
  await save(item);
  const row = requireValue(await currentDb().items.get(item.id));
  await currentDb().items.put({
    ...row,
    item: { ...row.item, content: { ...row.item.content, data: "AAAA" } },
  });
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const sharedItem = createItem();
  await save(sharedItem);
  const unreadable = createItem();
  const badItem = await encryptItem(
    requireValue(initial.keys.get(personal)),
    shared.id,
    1,
    unreadable.id,
    unreadable,
  );
  await currentDb().apply({ item: badItem, mutationId: badItem.revisionId, version: 1, cursor: 1 });
  await lockVault();
  await expect(openVault(initial.recoveryKey)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    items: [],
    selected: null,
    workspaces: [],
    workspaceId: null,
  });
  await currentDb().items.delete(item.id);
  await currentDb().items.delete(badItem.id);
  await openVault(initial.recoveryKey);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toStrictEqual([sharedItem]);
});
it("opens personal and healthy shared notes when a cached shared name cannot be decrypted", async () => {
  const personal = requireValue(useVault.getState().workspaceId);
  const item = { ...createItem(), title: "Personal notes" };
  await save(item);
  const broken = await newWorkspace(initial.bundle, initial.keys, "Broken team");
  const healthy = await newWorkspace(initial.bundle, initial.keys, "Healthy team");
  broken.metadata = await encryptWorkspaceName(
    requireValue(initial.keys.get(personal)),
    broken.id,
    "Wrong key",
  );
  await currentDb().meta.put({ key: "workspaces", value: [broken, healthy] });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState()).toMatchObject({
    phase: "open",
    workspaceId: personal,
    items: [item],
  });
  expect(useVault.getState().error).toContain("ワークスペース名を復号できません");
  expect(useVault.getState().workspaces.find((w) => w.id === broken.id)?.name).toBe(
    "名前を復号できないワークスペース",
  );
  expect(useVault.getState().workspaces.find((w) => w.id === healthy.id)?.name).toBe(
    "Healthy team",
  );
  await switchWorkspace(healthy.id);
  const sharedItem = { ...createItem(), title: "Healthy shared notes" };
  await save(sharedItem);
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items).toStrictEqual([sharedItem]);
  await switchWorkspace(personal);
  expect(useVault.getState().items).toStrictEqual([item]);
});
it("keeps authenticated cached names through bad cloud metadata and accepts repaired names", async () => {
  const personal = requireValue(useVault.getState().workspaceId);
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Last good name");
  const healthy = await newWorkspace(initial.bundle, initial.keys, "Healthy team");
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  await currentDb().meta.put({ key: "workspaces", value: [workspace, healthy] });
  const badMetadata = await encryptWorkspaceName(
    requireValue(initial.keys.get(personal)),
    workspace.id,
    "Wrong key",
  );
  const healthyMetadata = await encryptWorkspaceName(
    requireValue(initial.keys.get(personal)),
    personal,
    "Personal name",
  );
  let remote = [
    { ...workspace, metadata: badMetadata },
    healthy,
    { id: personal, ownerId: initial.bundle.id, metadata: healthyMetadata },
  ];
  vi.stubGlobal(
    "fetch",
    createWorkspaceMetadataFetchMock(() => remote),
  );
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)).toMatchObject({
    name: "Last good name",
    metadata: workspace.metadata,
  });
  expect(useVault.getState().workspaces.find((w) => w.id === personal)?.name).toBe("Personal name");
  expect(useVault.getState()).toMatchObject({ phase: "open", syncStatus: "同期済み" });
  const cached = v.parse(
    v.array(workspaceSchema),
    requireValue(await currentDb().meta.get("workspaces")).value,
  );
  expect(cached).toStrictEqual([workspace, healthy, remote[2]]);
  expect(JSON.stringify(cached)).not.toContain("Last good name");
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.name).toBe(
    "Last good name",
  );
  remote = [
    {
      ...workspace,
      metadata: await encryptWorkspaceName(
        requireValue(initial.keys.get(workspace.id)),
        workspace.id,
        "Repaired name",
      ),
    },
    healthy,
    remote[2],
  ];
  await syncNow();
  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.name).toBe(
    "Repaired name",
  );
  expect(requireValue(await currentDb().meta.get("workspaces")).value).toStrictEqual(remote);
});
it("does not replace cached workspace names with unverified cloud metadata while locked", async () => {
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Last good name");
  await currentDb().meta.put({ key: "workspaces", value: [workspace] });
  await lockVault();
  const badMetadata = await encryptWorkspaceName(
    requireValue(initial.keys.get(initial.bundle.vaults[0].id)),
    workspace.id,
    "Wrong key",
  );
  vi.stubGlobal(
    "fetch",
    createWorkspaceMetadataFetchMock(() => [{ ...workspace, metadata: badMetadata }]),
  );
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(requireValue(await currentDb().meta.get("workspaces")).value).toStrictEqual([workspace]);
  await openVault(initial.recoveryKey);
  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.name).toBe(
    "Last good name",
  );
});
it("rejects pasted invitation links outside the invitation URL format before sending a request", async () => {
  const code = `${crypto.randomUUID()}.${"a".repeat(43)}.${"b".repeat(43)}`;
  const fetch = mockApi(() => ({}));
  useVault.setState({ session: testSession() });
  const invalid = [
    `https://example.invalid/#invite=${code}`,
    `${location.origin}/?invite=${code}`,
    `${location.origin}/pages/#invite=${code}`,
    `${location.origin}/#invite=${code}.extra`,
  ];
  for (const link of invalid) {
    await expect(joinWorkspace(link)).rejects.toThrow("招待リンクまたはコードが不正です");
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("does not consume an invitation when its workspace metadata cannot be authenticated", async () => {
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Invited team");
  const raw = await workspaceKeyBytes(initial.keys, initial.bundle, workspace);
  const id = crypto.randomUUID();
  const token = encode(crypto.getRandomValues(new Uint8Array(32)));
  const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
  const encryptedKey = await encryptWorkspaceInvitation(raw, workspace.id, id, secret);
  raw.fill(0);
  const fetch = mockApi(() => ({
    ...workspace,
    keyVersion: 1,
    metadata: initial.bundle.vaults[0].master,
    encryptedKey,
  }));
  useVault.setState({ session: testSession() });
  await expect(
    joinWorkspace(`${location.origin}/#invite=${id}.${token}.${secret}`),
  ).rejects.toThrow("これはあなたが所有するワークスペースの招待リンクです");
  expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual([
    "/api/workspaces/invitations/preview",
  ]);
  expect(useVault.getState().workspaces).toHaveLength(1);
});

it("retries an interrupted segmented invitation and opens its old draft after locking offline", async () => {
  const owner = await setupVault(generateRecoveryKey());
  const id = crypto.randomUUID();
  const vaultId = crypto.randomUUID();
  const raw = crypto.getRandomValues(new Uint8Array(32 * 101));
  const legacy = {
    id: vaultId,
    ownerId: owner.bundle.id,
    keyVersion: 101,
    metadata: null,
    access: await wrapWorkspaceKey(owner.bundle, owner.keys, vaultId, raw),
  };
  raw.fill(0);
  owner.vakBytes.fill(0);
  await unlockWorkspaces(owner.keys, owner.bundle, [legacy]);
  const page = { ...createItem(), title: "Old offline workspace draft" };
  const saved = await encryptItem(
    itemKey(owner.keys, { vaultId, keyVersion: 1 }),
    vaultId,
    1,
    page.id,
    page,
  );
  await currentDb().save(saved);
  const outbox = await currentDb().queue.toArray();
  const migrated = await rotateWorkspace(owner.bundle, owner.keys, legacy);
  const predecessor = requireValue(migrated.history);
  await unlockWorkspaces(owner.keys, owner.bundle, [migrated]);
  const current = await rotateWorkspace(owner.bundle, owner.keys, migrated);
  const token = encode(crypto.getRandomValues(new Uint8Array(32)));
  const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
  const vmk = await workspaceKeyBytes(owner.keys, owner.bundle, current);
  const encryptedKey = await encryptWorkspaceInvitation(vmk, vaultId, id, secret, current.history);
  vmk.fill(0);
  owner.keys.clear();
  const preview = { ...current, role: "editor", encryptedKey };
  const code = `${location.origin}/#invite=${id}.${token}.${secret}`;
  let interrupted = true;
  let joinBody: unknown;
  const fetch = createSegmentedInviteFetchMock({
    preview,
    predecessor,
    isInterrupted: () => interrupted,
    onJoin: (body) => {
      joinBody = body;
    },
  });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await expect(joinWorkspace(code)).rejects.toThrow("history transfer interrupted");
  expect(joinBody).toBeUndefined();
  expect(await currentDb().queue.toArray()).toStrictEqual(outbox);
  interrupted = false;
  await joinWorkspace(code);
  expect(joinBody).toMatchObject({
    id,
    token,
    keyVersion: 103,
    historyDigest: current.history?.head.digest,
  });
  expect(useVault.getState().workspaceId).toBe(vaultId);
  expect(useVault.getState().items.map(({ title }) => title)).toContain(page.title);
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onTestFinished(() => online.mockRestore());
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.map(({ title }) => title)).toContain(page.title);
});
it("creates ordered siblings and children, selects new pages, and preserves edits across locking", async () => {
  await add();
  const root = useVault.getState().items[0];
  await add(root.id);
  await add();
  const state = useVault.getState();
  expect(state.items.map((item) => item.order)).toStrictEqual([0, 0, 1]);
  expect(state.selected).toBe(state.items[2].id);
  const edited = {
    ...root,
    title: "private title",
    tags: ["tag"],
    blocks: [{ type: "paragraph", content: "secret body" }],
  };
  const pending = save(edited);
  edited.title = "caller mutation";
  await pending;
  expect(useVault.getState().items.find((item) => item.id === root.id)?.title).toBe(
    "private title",
  );
  expect(useVault.getState().pending).toBe(3);
  expect(JSON.stringify(await currentDb().items.toArray())).not.toContain("secret body");
  await lockVault();
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], selected: null });
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.find((item) => item.id === root.id)?.title).toBe(
    "private title",
  );
});
it("refuses writes and moves while locked without changing persisted content", async () => {
  const item = createItem();
  await save(item);
  await lockVault();
  await expect(save({ ...item, title: "locked write" })).rejects.toThrow("ロック");
  await expect(movePage(item.id, item.id, "before")).rejects.toThrow("ロック");
  expect(await currentDb().revisions.count()).toBe(1);
});

it("clears workspaceNamePending on online personal workspace rename so fetchWorkspaces keeps the latest name", async () => {
  const personalId = requireValue(useVault.getState().workspaceId);
  const onlineSpy = vi.spyOn(navigator, "onLine", "get");
  onTestFinished(() => onlineSpy.mockRestore());
  onlineSpy.mockReturnValue(false);
  await renameWorkspace("Offline Name");
  expect(await currentDb().meta.get("workspaceNamePending")).toBeDefined();

  onlineSpy.mockReturnValue(true);
  const putMetadata: unknown[] = [];
  vi.stubGlobal("fetch", createPersonalRenameFetchMock(personalId, putMetadata));
  useVault.setState({ session: testSession() });

  await renameWorkspace("Online Name");
  expect(await currentDb().meta.get("workspaceNamePending")).toBeUndefined();
  expect(putMetadata).toHaveLength(1);

  await syncNow();
  expect(putMetadata).toHaveLength(1);
  expect(useVault.getState().workspaces.find((w) => w.id === personalId)?.name).toBe("Online Name");
});

it("rolls back failed offline renames on reconnect (prior pending name: false)", async () => {
  const db = currentDb();
  const [notes] = initial.bundle.vaults;
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onTestFinished(() => online.mockRestore());
  const beforePending = await db.meta.get("workspaceNamePending");
  const beforeList = await db.meta.get("workspaces");
  const put = spyFailWorkspaceCachePut(db);
  onTestFinished(() => put.mockRestore());
  await expect(renameWorkspace("Failed offline name")).rejects.toThrow(
    "cached workspace write failed",
  );
  put.mockRestore();
  expect(await db.meta.get("workspaceNamePending")).toStrictEqual(beforePending);
  expect(await db.meta.get("workspaces")).toStrictEqual(beforeList);
  online.mockReturnValue(true);
  const workspaceRef = {
    current: v.parse(workspaceSchema, {
      id: notes.id,
      ownerId: initial.bundle.id,
      metadata: null,
    }),
  };
  const sent: string[] = [];
  mockRollbackRenameApi(notes.id, workspaceRef, sent);
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(sent).toHaveLength(0);
});

it("rolls back failed offline renames on reconnect (prior pending name: true)", async () => {
  const db = currentDb();
  const [notes] = initial.bundle.vaults;
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onTestFinished(() => online.mockRestore());
  await renameWorkspace("Stable offline name");
  const beforePending = await db.meta.get("workspaceNamePending");
  const beforeList = await db.meta.get("workspaces");
  const put = spyFailWorkspaceCachePut(db);
  onTestFinished(() => put.mockRestore());
  await expect(renameWorkspace("Failed offline name")).rejects.toThrow(
    "cached workspace write failed",
  );
  put.mockRestore();
  expect(await db.meta.get("workspaceNamePending")).toStrictEqual(beforePending);
  expect(await db.meta.get("workspaces")).toStrictEqual(beforeList);
  online.mockReturnValue(true);
  const workspaceRef = {
    current: v.parse(workspaceSchema, {
      id: notes.id,
      ownerId: initial.bundle.id,
      metadata: null,
    }),
  };
  const sent: string[] = [];
  mockRollbackRenameApi(notes.id, workspaceRef, sent);
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(sent).toHaveLength(1);
  expect(
    await decryptWorkspaceName(requireValue(initial.keys.get(notes.id)), workspaceRef.current),
  ).toBe("Stable offline name");
});

it("publishes a personal name saved offline under the current generation after rotation", async () => {
  await renameWorkspace("Offline name before rotation");
  const [notes] = initial.bundle.vaults;
  const rotated = await rotateVaultWithNewAccessKey(initial.bundle, notes.id, initial.recoveryKey);
  rotated.vakBytes.fill(0);
  await lockVault();
  await currentDb().meta.put({ key: "bundle", value: rotated.bundle });
  await openVault(initial.recoveryKey);
  const currentKeys = await unlock(rotated.bundle, initial.recoveryKey);
  const workspaceRef = {
    current: v.parse(workspaceSchema, {
      id: notes.id,
      ownerId: rotated.bundle.id,
      metadata: null,
    }),
  };
  const keyVersions: unknown[] = [];
  const fetch = mockRotatedRenameApi({
    notesId: notes.id,
    bundle: rotated.bundle,
    workspaceRef,
    keyVersions,
  });
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(keyVersions).toStrictEqual([2]);
  expect(fetch.mock.calls.some((call) => isWorkspacePutCall(notes.id, call))).toBe(true);
  expect(
    await decryptWorkspaceName(requireValue(currentKeys.get(notes.id)), workspaceRef.current),
  ).toBe("Offline name before rotation");
  await expect(
    decryptWorkspaceName(requireValue(initial.keys.get(notes.id)), workspaceRef.current),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  expect(await currentDb().meta.get("workspaceNamePending")).toBeUndefined();
});

it("recovers held workspace drafts to personal vault and publishes re-encrypted drafts", async () => {
  const created = await newWorkspace(initial.bundle, initial.keys, "Team drafts");
  const ownerId = crypto.randomUUID();
  const membershipId = crypto.randomUUID();
  const baseWorkspace = {
    ...created,
    ownerId,
    role: "editor" as const,
    membershipId,
    joinedKeyVersion: 1,
    access: await wrapWorkspaceKey(
      initial.bundle,
      initial.keys,
      created.id,
      await workspaceKeyBytes(initial.keys, initial.bundle, created),
      undefined,
      membershipId,
    ),
  };
  await unlockWorkspaces(initial.keys, initial.bundle, [baseWorkspace]);
  const v1Key = requireValue(initial.keys.get(created.id));
  const oldAsset = await encryptAttachment(v1Key, created.id, 1, new Uint8Array([9, 8, 7]));
  const ackLostAsset = await encryptAttachment(v1Key, created.id, 1, new Uint8Array([5, 6]));
  const sharedAsset = await encryptAttachment(v1Key, created.id, 1, new Uint8Array([3, 2]));
  const heldPage = {
    ...createItem(),
    title: "Held draft page",
    blocks: [
      {
        type: "paragraph",
        content: `veylo-file:${oldAsset.id} #file=${ackLostAsset.id} #file=${sharedAsset.id}`,
      },
    ],
  };
  const ancestor = loadPage(heldPage, crypto.randomUUID());
  const otherDevice = loadPage(snapshotPage(ancestor), crypto.randomUUID());
  editPage(otherDevice, { ...heldPage, tags: ["from other device"] }, heldPage);
  const v1Item = await encryptItem(v1Key, created.id, 1, heldPage.id, snapshotPage(ancestor));
  editPage(ancestor, { ...heldPage, title: "Newer local edit" }, heldPage);
  const newer = await encryptItem(v1Key, created.id, 1, heldPage.id, snapshotPage(ancestor));
  ancestor.doc.destroy();
  await currentDb().attachments.put({ id: ackLostAsset.id, asset: ackLostAsset, uploaded: 0 });
  await currentDb().attachments.put({ id: sharedAsset.id, asset: sharedAsset, uploaded: 0 });
  await currentDb().attachments.put({ id: oldAsset.id, asset: oldAsset, uploaded: 0 });
  await currentDb().save(v1Item);

  // Rejoined at keyVersion 2 -> v1 draft + attachment become held.
  const rotated = await rotateWorkspace(initial.bundle, initial.keys, baseWorkspace);
  const newMembership = crypto.randomUUID();
  const rejoined: Workspace = {
    ...rotated,
    role: "editor",
    membershipId: newMembership,
    joinedKeyVersion: 2,
    access: await wrapWorkspaceKey(
      initial.bundle,
      initial.keys,
      created.id,
      await workspaceKeyBytes(initial.keys, initial.bundle, rotated),
      rotated.history,
      newMembership,
    ),
  };
  await currentDb().meta.put({ key: "workspaces", value: [rejoined] });
  await lockVault();
  await openVault(initial.recoveryKey);
  const list = await listHeldWorkspaceDrafts();
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({
    workspaceId: created.id,
    workspaceName: "Team drafts",
    revoked: false,
    canPublish: true,
    draftCount: 1,
    attachmentCount: 3,
    pages: [{ id: heldPage.id, title: "Held draft page" }],
  });

  await unlockWorkspaces(initial.keys, initial.bundle, [rejoined]);
  const registeredAsset = await encryptAttachment(
    requireValue(initial.keys.get(created.id)),
    created.id,
    2,
    new Uint8Array([3, 2]),
    sharedAsset.id,
  );
  const concurrentAsset = await encryptAttachment(
    requireValue(initial.keys.get(created.id)),
    created.id,
    2,
    new Uint8Array([9, 8, 7]),
    oldAsset.id,
  );
  const publishedEvents: SyncEvent[] = [];
  const uploadedFiles: string[] = [];
  const registeredFiles = new Map(
    [ackLostAsset, registeredAsset].map((file) => [`/api/files/${file.id}`, file]),
  );
  let revoked = false;
  vi.stubGlobal(
    "fetch",
    createHeldDraftsFetchMock({
      rejoined,
      registeredFiles,
      concurrentAsset,
      newer,
      publishedEvents,
      uploadedFiles,
      isRevoked: () => revoked,
    }),
  );
  useVault.setState({ session: testSession() });
  await expect(publishHeldWorkspaceDrafts(created.id)).rejects.toThrow("下書きが更新されました");
  expect((await currentDb().queueByVault(created.id)).map(({ id }) => id)).toStrictEqual([
    newer.revisionId,
  ]);
  expect(await currentDb().attachments.get(ackLostAsset.id)).toMatchObject({
    uploaded: 0,
    asset: ackLostAsset,
  });
  const deleted = createItem();
  await currentDb().save(await encryptItem(v1Key, created.id, 1, deleted.id, deleted, true));

  runtime.writes = Promise.reject(new Error("prior write failed"));
  expect(await publishHeldWorkspaceDrafts(created.id)).toStrictEqual({
    publishedPages: 2,
    publishedAttachments: 3,
  });
  await syncNow();
  expect(publishedEvents).toHaveLength(2);
  await unlockWorkspaces(initial.keys, initial.bundle, [rejoined]);
  const event = requireValue(publishedEvents.find(({ item }) => item.id === heldPage.id));
  const value = await decryptItem(itemKey(initial.keys, event.item), event.item);
  const published = loadPage(value, event.item.revisionId);
  expect(published.base).toBe(otherDevice.base);
  expect(mergePage(published, otherDevice)).toBe(true);
  expect(readPage(published)).toMatchObject({
    title: "Newer local edit",
    tags: ["from other device"],
  });
  published.doc.destroy();
  otherDevice.doc.destroy();
  const tombstone = requireValue(publishedEvents.find(({ item }) => item.id === deleted.id)).item;
  const deletedPage = loadPage(
    await decryptItem(itemKey(initial.keys, tombstone), tombstone),
    tombstone.revisionId,
  );
  expect(tombstone.deleted).toBe(true);
  expect(pageDeleted(deletedPage)).toBe(true);
  deletedPage.doc.destroy();
  expect(await currentDb().attachments.get(ackLostAsset.id)).toMatchObject({
    uploaded: 1,
    asset: ackLostAsset,
  });
  expect(uploadedFiles).toStrictEqual([`/api/files/${oldAsset.id}`]);
  expect(await currentDb().attachments.get(sharedAsset.id)).toMatchObject({
    uploaded: 1,
    asset: registeredAsset,
  });
  expect(await currentDb().attachments.get(oldAsset.id)).toMatchObject({
    uploaded: 1,
    asset: concurrentAsset,
  });
  expect(await listHeldWorkspaceDrafts()).toStrictEqual([]);

  // 2) Test copyHeldWorkspaceDraftsToPersonal when revoked.
  await unlockWorkspaces(initial.keys, initial.bundle, [rejoined]);
  const revokedAsset = await encryptAttachment(
    requireValue(initial.keys.get(created.id)),
    created.id,
    2,
    new Uint8Array([3, 4]),
  );
  const parent = createItem();
  const child = createItem();
  const removedPage = createItem();
  const literal = `#page=${child.id}`;
  const unchanged = [
    { type: "paragraph", content: literal },
    { type: "codeBlock", content: [{ type: "text", text: literal, styles: {} }] },
    {
      type: "paragraph",
      content: [
        { ...draftLink(child.id), href: `https://example.org/${literal}` },
        { ...draftLink(child.id), href: `${literal}-suffix` },
        { type: "link", content: "missing href" },
        draftLink(removedPage.id),
        draftLink(crypto.randomUUID()),
      ],
    },
  ];
  const revokedPage = {
    ...parent,
    title: "Revoked held draft",
    blocks: [
      { type: "paragraph", content: `veylo-file:${revokedAsset.id} #file=${ackLostAsset.id}` },
      {
        type: "paragraph",
        children: [{ type: "paragraph", content: [draftLink(child.id), draftLink(parent.id)] }],
      },
      ...unchanged,
    ],
  };
  const childPage = {
    ...child,
    parentId: parent.id,
    title: "Held child",
    blocks: [{ type: "paragraph", content: [draftLink(parent.id)] }],
  };
  await currentDb().attachments.put({ id: revokedAsset.id, asset: revokedAsset, uploaded: 0 });
  for (const page of [revokedPage, childPage, removedPage]) {
    await currentDb().save(
      await encryptItem(
        requireValue(initial.keys.get(created.id)),
        created.id,
        2,
        page.id,
        page,
        page === removedPage,
      ),
    );
  }
  const sourceQueue = await currentDb().queueByVault(created.id);
  revoked = true;
  await currentDb().meta.put({ key: "workspaces", value: [{ ...rejoined, revoked: true }] });
  const personalId = initial.bundle.vaults[0].id;
  await switchWorkspace(personalId);
  expect(await copyHeldWorkspaceDraftsToPersonal(created.id)).toStrictEqual({
    copiedPages: 2,
    copiedAttachments: 2,
  });
  expect(await listHeldWorkspaceDrafts()).toMatchObject([{ revoked: true, draftCount: 3 }]);
  expect(await currentDb().queueByVault(created.id)).toStrictEqual(sourceQueue);
  const personal = requireValue(
    useVault.getState().items.find((item) => item.title === revokedPage.title),
  );
  const copiedChild = requireValue(
    useVault.getState().items.find((item) => item.title === childPage.title),
  );
  expect(personal.id).not.toBe(parent.id);
  expect(copiedChild.id).not.toBe(child.id);
  expect(copiedChild.parentId).toBe(personal.id);
  expect(personal.blocks.slice(1)).toStrictEqual([
    {
      type: "paragraph",
      children: [
        { type: "paragraph", content: [draftLink(copiedChild.id), draftLink(personal.id)] },
      ],
    },
    ...unchanged,
  ]);
  expect(copiedChild.blocks).toStrictEqual([
    { type: "paragraph", content: [draftLink(personal.id)] },
  ]);
  const content = JSON.stringify(personal.blocks);
  expect(content).not.toContain(ackLostAsset.id);
  expect(content).not.toContain(revokedAsset.id);
  const ref = requireValue(/#file=([0-9a-f-]{36})/.exec(content)?.[1]);
  const copiedAsset = requireValue(await currentDb().attachments.get(ref)).asset;
  expect(copiedAsset.vaultId).toBe(personalId);
  expect(await decryptAttachment(initial.keys, copiedAsset)).toStrictEqual(new Uint8Array([5, 6]));
});

it("rotates shared keys idempotently with WebAuthn and verifies workspace device codes", async () => {
  await authenticator.register({
    rp: { id: window.location.hostname, name: "Veylo" },
    user: { id: encode(new TextEncoder().encode("owner")), name: "owner", displayName: "owner" },
    challenge: encode(crypto.getRandomValues(new Uint8Array(16))),
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  });
  const ownerDeviceId = crypto.randomUUID();
  const ownerDevice = await generateDeviceKeyPair(ownerDeviceId);
  await commitDeviceIdentity(currentDb(), ownerDevice);
  const member = await setupVault(generateRecoveryKey());
  const memberDevice = await generateDeviceKeyPair(crypto.randomUUID());
  const secondMemberDevice = await generateDeviceKeyPair(crypto.randomUUID());
  const created = await newWorkspace(initial.bundle, initial.keys, "Distributed Vault");
  const membershipB = crypto.randomUUID();
  const membershipC = crypto.randomUUID();
  const ownerMembershipId = crypto.randomUUID();
  const ownRecipient = {
    membershipId: ownerMembershipId,
    userId: initial.bundle.id,
    role: "editor" as const,
    deviceId: ownerDeviceId,
    keyFingerprint: ownerDevice.fingerprint,
    signPublicKey: ownerDevice.signPublicKey,
    encryptPublicKey: ownerDevice.encryptPublicKey,
  };
  const recipientB = {
    membershipId: membershipB,
    userId: member.bundle.id,
    role: "editor" as const,
    deviceId: memberDevice.deviceId,
    keyFingerprint: memberDevice.fingerprint,
    signPublicKey: memberDevice.signPublicKey,
    encryptPublicKey: memberDevice.encryptPublicKey,
  };
  await currentDb().meta.put({ key: "workspaces", value: [{ ...created, rotationPending: true }] });
  await lockVault();
  await openVault(initial.recoveryKey);
  await switchWorkspace(created.id);

  const state: DistributedRotationState = {
    created,
    ownerDeviceId,
    ownerMembershipId,
    memberUserId: member.bundle.id,
    membershipB,
    membershipC,
    ownRecipient,
    recipientB,
    secondMemberDevice,
    postedRotations: [],
    failOnce: true,
    loseAck: false,
    removed: false,
    memberBActive: true,
    secondDeviceActive: true,
    memberRole: "editor",
    conflictOnce: false,
    presentedMembershipB: membershipB,
    ownerGrant: undefined,
    substituteGrant: undefined,
    segments: new Map<number, unknown>(),
    remoteList: [{ ...created, rotationPending: true }],
  };
  vi.stubGlobal("fetch", createDistributedRotationFetchMock(state));
  useVault.setState({ session: testSession(true, ownerDeviceId) });
  await expect(removeWorkspaceMembers(created.id, [membershipC])).rejects.toThrow("端末を照合");
  expect(state.postedRotations).toHaveLength(0);
  const memberCode = formatWorkspaceVerificationCode({
    workspaceId: created.id,
    userId: member.bundle.id,
    deviceId: memberDevice.deviceId,
    keyFingerprint: memberDevice.fingerprint,
  });
  await verifyWorkspaceDeviceCode(created.id, member.bundle.id, memberCode);
  await verifyWorkspaceDeviceCode(
    created.id,
    member.bundle.id,
    formatWorkspaceVerificationCode({
      workspaceId: created.id,
      userId: member.bundle.id,
      deviceId: secondMemberDevice.deviceId,
      keyFingerprint: secondMemberDevice.fingerprint,
    }),
  );

  // Verified device pins alone cannot establish initial membership eligibility.
  await expect(removeWorkspaceMembers(created.id, [membershipC])).rejects.toThrow("変更を確認");
  expect(state.postedRotations).toHaveLength(0);
  const initialApproval = await previewWorkspaceRosterChange(created.id, undefined, [membershipC]);
  state.presentedMembershipB = crypto.randomUUID();
  await expect(rotateWorkspaceKeys(created.id, initialApproval.approval)).rejects.toThrow(
    "変更を確認",
  );
  expect(state.postedRotations).toHaveLength(0);
  state.presentedMembershipB = membershipB;
  await expect(rotateWorkspaceKeys(created.id, initialApproval.approval)).rejects.toThrow(
    expect.objectContaining({ code: "TIMEOUT" }),
  );
  await rotateWorkspaceKeys(created.id, initialApproval.approval);
  expect(state.postedRotations).toHaveLength(2);
  expect(state.postedRotations[0].rotationId).toBe(state.postedRotations[1].rotationId);
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyVersion).toBe(2);

  state.conflictOnce = true;
  await expect(rotateWorkspaceKeys(created.id)).rejects.toMatchObject({ status: 409 });
  const rejectedRotation = requireValue(state.postedRotations.at(-1)).rotationId;
  state.loseAck = true;
  state.substituteGrant = state.ownerGrant;
  await expect(rotateWorkspaceKeys(created.id)).rejects.toThrow(
    expect.objectContaining({ code: "TIMEOUT" }),
  );
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyVersion).toBe(2);
  expect(requireValue(state.postedRotations.at(-1)).rotationId).not.toBe(rejectedRotation);
  state.substituteGrant = undefined;
  await rotateWorkspaceKeys(created.id);
  expect(requireValue(state.postedRotations.at(-1)).rotationId).toBe(
    requireValue(state.postedRotations.at(-2)).rotationId,
  );
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)).toMatchObject({
    name: "Distributed Vault",
    keyVersion: 3,
    grantRequired: true,
    grantDeviceId: ownerDeviceId,
  });
  const ownerVerifyCode = await workspaceVerificationCode(created.id);
  expect(ownerVerifyCode.startsWith("wsverify1.")).toBe(true);

  // A role change must be explicitly approved against the previous signed roster.
  const approval = await previewWorkspaceRosterChange(created.id, {
    membershipId: membershipB,
    role: "viewer",
  });
  expect(state.memberRole).toBe("editor");
  expect(approval.approval.roster.members).toContainEqual({
    membershipId: membershipB,
    userId: member.bundle.id,
    role: "viewer",
  });
  await expect(
    rotateWorkspaceKeys(created.id, {
      ...approval.approval,
      roleChange: { membershipId: membershipB, role: "editor" },
    }),
  ).rejects.toThrow("変更を確認");
  await rotateWorkspaceKeys(created.id, approval.approval);
  expect(state.memberRole).toBe("viewer");
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyVersion).toBe(4);

  // An approved device exclusion survives a forged conflict and an old signed grant.
  state.secondDeviceActive = false;
  await expect(rotateWorkspaceKeys(created.id)).rejects.toThrow("変更を確認");
  const deviceApproval = await previewWorkspaceRosterChange(created.id);
  state.conflictOnce = true;
  await expect(rotateWorkspaceKeys(created.id, deviceApproval.approval)).rejects.toMatchObject({
    status: 409,
  });
  const rejectedDeviceRotation = requireValue(state.postedRotations.at(-1));
  expect(await currentDb().meta.get(`workspace-rotation:${created.id}`)).toBeUndefined();
  expect(
    (await currentDb().meta.get(`workspace-rotation-removals:${created.id}`))?.value,
  ).toStrictEqual({
    membershipIds: [],
    deviceIds: [secondMemberDevice.deviceId],
  });
  state.secondDeviceActive = true;
  await syncNow();
  await rotateWorkspaceKeys(created.id);
  const deviceRotation = requireValue(state.postedRotations.at(-1));
  expect(deviceRotation.rotationId).not.toBe(rejectedDeviceRotation.rotationId);
  expect(deviceRotation.removedMembershipIds).toStrictEqual([]);
  expect(deviceRotation.grants.map((grant) => grant.targetDeviceId).toSorted()).toStrictEqual(
    [ownerDeviceId, memberDevice.deviceId].toSorted(),
  );
  expect(deviceRotation.checkpoint.retiredDeviceIds).toContain(secondMemberDevice.deviceId);
  expect(await currentDb().meta.get(`workspace-rotation-removals:${created.id}`)).toBeUndefined();
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyVersion).toBe(5);
  state.secondDeviceActive = false;

  // A member can depart independently before the owner explicitly excludes that membership.
  state.memberBActive = false;
  state.remoteList = state.remoteList.map((workspace) => ({
    ...workspace,
    rotationPending: true,
  }));
  await syncNow();
  await expect(rotateWorkspaceKeys(created.id)).rejects.toThrow("参加資格");
  state.conflictOnce = true;
  await expect(removeWorkspaceMembers(created.id, [membershipB])).rejects.toMatchObject({
    status: 409,
  });
  const rejectedRemoval = requireValue(state.postedRotations.at(-1));
  expect(await currentDb().meta.get(`workspace-rotation:${created.id}`)).toBeUndefined();
  expect(
    (await currentDb().meta.get(`workspace-rotation-removals:${created.id}`))?.value,
  ).toStrictEqual({
    membershipIds: [membershipB],
    deviceIds: [memberDevice.deviceId, secondMemberDevice.deviceId].toSorted(),
  });

  // Replaying the old valid grant and presenting B again must not undo the approved removal.
  state.memberBActive = true;
  await rotateWorkspaceKeys(created.id);
  expect(requireValue(state.postedRotations.at(-1))).toMatchObject({
    removedMembershipIds: [membershipB],
    grants: [{ targetDeviceId: ownerDeviceId }],
  });
  expect(requireValue(state.postedRotations.at(-1)).rotationId).not.toBe(
    rejectedRemoval.rotationId,
  );
  expect(await currentDb().meta.get(`workspace-rotation-removals:${created.id}`)).toBeUndefined();
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyVersion).toBe(6);
  const authorizedCount = state.postedRotations.length;
  state.memberBActive = true;
  state.presentedMembershipB = crypto.randomUUID();
  // Re-verifying the same device cannot authorize a new membership.
  await verifyWorkspaceDeviceCode(created.id, member.bundle.id, memberCode);
  await expect(rotateWorkspaceKeys(created.id)).rejects.toThrow("参加資格");
  expect(state.postedRotations).toHaveLength(authorizedCount);
  state.memberBActive = false;
  const { offer } = await workspaceAdmissionActions.invite(created.id, "viewer");
  const reply = await acceptWorkspaceOffer(offer, member.bundle.id, memberDevice);
  const secondReply = await acceptWorkspaceOffer(offer, member.bundle.id, secondMemberDevice);
  const responses = [reply, secondReply].map((r) => JSON.stringify(r)).join("\n");
  const issued = JSON.stringify(offer);
  await expect(
    workspaceAdmissionActions.approve(
      issued,
      [reply, reply].map((r) => JSON.stringify(r)).join("\n"),
    ),
  ).rejects.toThrow("参加要求");
  await expect(
    workspaceAdmissionActions.approve(
      issued,
      JSON.stringify({ ...reply, offer: { ...offer, role: "editor" } }),
    ),
  ).rejects.toThrow("参加要求");
  expect(state.postedRotations).toHaveLength(authorizedCount);
  state.failOnce = true;
  await expect(workspaceAdmissionActions.approve(issued, responses)).rejects.toMatchObject({
    status: 500,
  });
  const uncertain = requireValue(state.postedRotations.at(-1));
  // Reopening settings must not require a second signature or change the approved role.
  const retry = await workspaceAdmissionActions.invite(created.id, "editor");
  expect(retry).toStrictEqual({ offer, responses });
  state.loseAck = true;
  await workspaceAdmissionActions.approve(JSON.stringify(retry.offer), retry.responses);
  expect(state.postedRotations.at(-1)).toStrictEqual(uncertain);
  const joined = requireValue(state.postedRotations.at(-1));
  expect(joined.checkpoint.admission).toStrictEqual({ ...reply, additional: [secondReply] });
  expect(joined.grants.map((g) => g.membershipId).toSorted()).toStrictEqual(
    [ownerMembershipId, offer.requestId, offer.requestId].toSorted(),
  );
  expect(await currentDb().meta.get(`workspace-rotation:${created.id}`)).toBeUndefined();
  await expect(workspaceAdmissionActions.approve(issued, responses)).rejects.toThrow("参加要求");
});

function expectWorkspaceKeyPending(id: string, pending: true | undefined) {
  expect(useVault.getState().workspaces.find((w) => w.id === id)?.keyPending).toBe(pending);
}

it("auto-claims pending grants via syncNow and fails closed per workspace on invalid grant without locking personal vault", async () => {
  const personalPage = { ...createItem(), title: "Personal page" };
  await save(personalPage);
  await currentDb().queue.clear();
  const owner = await setupVault(generateRecoveryKey());
  const ownerDevice = await generateDeviceKeyPair(crypto.randomUUID());
  const memberDeviceId = crypto.randomUUID();
  const memberDevice = await generateDeviceKeyPair(memberDeviceId);
  await commitDeviceIdentity(currentDb(), memberDevice);

  const created = await newWorkspace(owner.bundle, owner.keys, "Member Distributed");
  await unlockWorkspaces(owner.keys, owner.bundle, [created]);
  const rotatedSource = await rotateWorkspaceForMembers(owner.bundle, owner.keys, created);
  const membershipB = crypto.randomUUID();
  const recipientB = {
    membershipId: membershipB,
    userId: initial.bundle.id,
    role: "viewer" as const,
    deviceId: memberDevice.deviceId,
    keyFingerprint: memberDevice.fingerprint,
    signPublicKey: memberDevice.signPublicKey,
    encryptPublicKey: memberDevice.encryptPublicKey,
  };
  const ownerRecipient = {
    membershipId: crypto.randomUUID(),
    userId: owner.bundle.id,
    role: "editor" as const,
    deviceId: ownerDevice.deviceId,
    keyFingerprint: ownerDevice.fingerprint,
    signPublicKey: ownerDevice.signPublicKey,
    encryptPublicKey: ownerDevice.encryptPublicKey,
  };
  const checkpoint = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, {
    v: 1,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId: created.id,
    ownerId: owner.bundle.id,
    ownerDeviceId: ownerDevice.deviceId,
    ownerSignPublicKey: ownerDevice.signPublicKey,
    ownerEncryptPublicKey: ownerDevice.encryptPublicKey,
    rotationId: crypto.randomUUID(),
    metadata: requireValue(rotatedSource.nextWorkspace.metadata),
    removedMembershipIds: [],
    ownerKeyFingerprint: ownerDevice.fingerprint,
    keyVersion: 2,
    historyDigest: requireValue(rotatedSource.nextWorkspace.history).head.digest,
    members: [
      { membershipId: membershipB, userId: initial.bundle.id, role: "viewer" },
      { membershipId: ownerRecipient.membershipId, userId: owner.bundle.id, role: "editor" },
    ],
    recipients: [recipientB, ownerRecipient],
    rotatedAt: Date.now(),
  });
  const initialGrant = await createGrantAndZeroKey({
    workspaceKeyBytes: rotatedSource.currentKeyBytes,
    checkpoint,
    approverDevice: ownerDevice,
    recipients: [recipientB],
  });
  const memberEntry: Workspace = {
    ...created,
    keyVersion: 2,
    membershipId: membershipB,
    role: "viewer",
    joinedKeyVersion: 1,
    grantRequired: true,
    access: undefined,
    metadata: rotatedSource.nextWorkspace.metadata,
    history: rotatedSource.nextWorkspace.history,
  };
  const grantState: MemberGrantFetchState = {
    workspaceId: created.id,
    memberDeviceId: memberDevice.deviceId,
    memberEntry,
    grant: initialGrant,
    returnBadGrant: false,
    publishHistory: false,
    missedHistory: new Map<number, KeyHistorySegment>(),
    checkpoints: new Map<number, WorkspaceCheckpoint>([[2, checkpoint]]),
    sharedPulls: [],
  };
  vi.stubGlobal("fetch", createMemberGrantFetchMock(grantState));
  useVault.setState({ session: testSession(true, memberDeviceId) });

  // A valid grant without an independently verified owner is held.
  await syncNow();
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)).toMatchObject({
    keyPending: true,
  });
  expect(useVault.getState()).toMatchObject({
    phase: "open",
    pending: 0,
    conflicts: 0,
    unsaved: 0,
    syncStatus: "共有鍵の受領待ち",
  });
  expect(useVault.getState().items.map(({ id }) => id)).toContain(personalPage.id);

  await switchWorkspace(created.id);
  grantState.sharedPulls.length = 0;
  await syncNow();
  expect(useVault.getState().workspaceId).toBe(created.id);
  expect(useVault.getState().syncStatus).toBe("共有鍵の受領待ち");
  expect(grantState.sharedPulls).toStrictEqual([]);
  expect(useVault.getState().items.map(({ id }) => id)).not.toContain(personalPage.id);
  const ownerCode = formatWorkspaceVerificationCode({
    workspaceId: created.id,
    userId: owner.bundle.id,
    deviceId: ownerDevice.deviceId,
    keyFingerprint: ownerDevice.fingerprint,
  });
  grantState.returnBadGrant = true;
  await verifyWorkspaceDeviceCode(created.id, owner.bundle.id, ownerCode);
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)).toMatchObject({
    keyPending: true,
  });
  expect(useVault.getState().syncStatus).toBe("共有鍵の受領待ち");
  expect(grantState.sharedPulls).toStrictEqual([]);
  grantState.returnBadGrant = false;
  await syncNow();
  const recoveredEntry = requireValue(
    useVault.getState().workspaces.find((w) => w.id === created.id),
  );
  expect(recoveredEntry.keyPending).toBeUndefined();
  expect(recoveredEntry.name).toBe("Member Distributed");
  expect(grantState.sharedPulls.length).toBeGreaterThan(0);
  expect(useVault.getState().syncStatus).toBe("同期済み");

  // A cached verified grant must not suppress retries when the remote fingerprint returns
  // to its previously verified value after a rejected, unsigned role change.
  for (const selective of [false, true]) {
    memberEntry.role = "editor";
    await syncNow();
    expectWorkspaceKeyPending(created.id, true);
    expect(useVault.getState().syncStatus).toBe("共有鍵の受領待ち");
    memberEntry.role = "viewer";
    const heartbeat = v.parse(syncStatusSchema, {
      type: "status",
      cursor: 0,
      keys: await syncFingerprint([1, v.parse(keyBundleSchema, initial.bundle)]),
      workspaces: await workspaceFingerprint([
        { id: initial.bundle.vaults[0].id, ownerId: initial.bundle.id, metadata: null },
        memberEntry,
      ]),
      selective,
    });
    await syncStatus(heartbeat, created.id, created.id);
    await runtime.syncDone;
    expectWorkspaceKeyPending(created.id, undefined);
    expect(useVault.getState().syncStatus).toBe("同期済み");
    await syncStatus(heartbeat, created.id, created.id);
    expect(runtime.syncDone).toBeUndefined();
  }

  let latest = rotatedSource.nextWorkspace;
  for (let version = 3; version <= 4; version++) {
    const currentHistory = requireValue(latest.history);
    await unlockWorkspaces(owner.keys, owner.bundle, [latest], async (_id, head) =>
      grantState.missedHistory.get(head.keyVersion),
    );
    grantState.missedHistory.set(currentHistory.head.keyVersion, currentHistory);
    const next = await rotateWorkspaceForMembers(owner.bundle, owner.keys, latest);
    latest = next.nextWorkspace;
    const history = requireValue(latest.history);
    const metadata = requireValue(latest.metadata);
    const nextCheckpoint = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, {
      ...checkpoint,
      previousCheckpointDigest: await workspaceCheckpointDigest(
        requireValue(grantState.checkpoints.get(version - 1)),
      ),
      rotationId: crypto.randomUUID(),
      keyVersion: version,
      metadata,
      historyDigest: history.head.digest,
    });
    grantState.checkpoints.set(version, nextCheckpoint);
    grantState.grant = await createGrantAndZeroKey({
      workspaceKeyBytes: next.currentKeyBytes,
      checkpoint: nextCheckpoint,
      approverDevice: ownerDevice,
      recipients: [recipientB],
    });
    Object.assign(memberEntry, { keyVersion: version, history, metadata });
  }

  grantState.sharedPulls.length = 0;
  await syncNow();
  expect(grantState.sharedPulls).toStrictEqual([]);
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyPending).toBe(true);
  expect(useVault.getState().syncStatus).toBe("共有鍵の受領待ち");
  const cached = v.parse(
    v.array(workspaceSchema),
    (await currentDb().meta.get("workspaces"))?.value,
  );
  expect(cached.find((w) => w.id === created.id)?.keyVersion).toBe(2);

  grantState.publishHistory = true;
  await syncNow();
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)).toMatchObject({
    keyVersion: 4,
    name: "Member Distributed",
    grantDeviceId: memberDeviceId,
  });
  expect(grantState.sharedPulls.length).toBeGreaterThan(0);
  expect(useVault.getState().syncStatus).toBe("同期済み");

  for (const [version, role] of [
    [5, "editor"],
    [6, "viewer"],
  ] as const) {
    const currentHistory = requireValue(latest.history);
    await unlockWorkspaces(owner.keys, owner.bundle, [latest], async (_id, head) =>
      grantState.missedHistory.get(head.keyVersion),
    );
    grantState.missedHistory.set(currentHistory.head.keyVersion, currentHistory);
    const next = await rotateWorkspaceForMembers(owner.bundle, owner.keys, latest);
    latest = next.nextWorkspace;
    const history = requireValue(latest.history);
    const metadata = requireValue(latest.metadata);
    const nextRecipient = { ...recipientB, role };
    const nextCheckpoint = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, {
      ...checkpoint,
      previousCheckpointDigest: await workspaceCheckpointDigest(
        requireValue(grantState.checkpoints.get(version - 1)),
      ),
      rotationId: crypto.randomUUID(),
      keyVersion: version,
      metadata,
      historyDigest: history.head.digest,
      members: [
        { membershipId: membershipB, userId: initial.bundle.id, role },
        { membershipId: ownerRecipient.membershipId, userId: owner.bundle.id, role: "editor" },
      ],
      recipients: [nextRecipient, ownerRecipient],
    });
    grantState.checkpoints.set(version, nextCheckpoint);
    grantState.grant = await createGrantAndZeroKey({
      workspaceKeyBytes: next.currentKeyBytes,
      checkpoint: nextCheckpoint,
      approverDevice: ownerDevice,
      recipients: [nextRecipient],
    });
    Object.assign(memberEntry, { keyVersion: version, history, metadata, role });
    grantState.sharedPulls.length = 0;
    await syncNow();
    expectWorkspaceKeyPending(created.id, undefined);
    expect(useVault.getState().workspaces.find((w) => w.id === created.id)).toMatchObject({
      keyVersion: version,
      name: "Member Distributed",
      role,
      grantDeviceId: memberDeviceId,
    });
    expect(grantState.sharedPulls.length).toBeGreaterThan(0);
  }
});
