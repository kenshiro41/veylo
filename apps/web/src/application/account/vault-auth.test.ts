import * as v from "valibot";
import { vi, expect, it } from "vite-plus/test";
import { testSession } from "../../../../../tests/fixtures/session";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import {
  currentDb,
  registerFixtureHooks,
  passkey,
  initial,
} from "@/application/account/vault-auth.fixture";
import {
  connect,
  disconnect,
  leaveWorkspace,
  lockVault,
  openVault,
  save,
  syncNow,
  useVault,
  stopSharing,
  switchWorkspace,
} from "@/application/vault.client";
import { createItem } from "@veylo/core";
import { newWorkspace, decryptItem, itemKey, unlockWorkspaces } from "@veylo/crypto";
import {
  type KeyBundle,
  type SyncEvent,
  type Workspace,
  keyBundleSchema,
  mutationSchema,
  workspaceAccessSchema,
  envelopeSchema,
} from "@veylo/shared";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody, routeFetch } from "../../../../../tests/fixtures/http";
import { requireValue } from "../../../../../tests/fixtures/required";
registerFixtureHooks();
const optionDeviceId = crypto.randomUUID();
const authOpts = () => ({
  challenge: "challenge",
  expiresInMs: 300000,
  rp: { name: "Veylo" },
  user: { id: "user", name: "user", displayName: "user" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  deviceId: optionDeviceId,
});

const approvedSessionResponse = () =>
  Response.json({
    userId: initial.bundle.id,
    approved: true,
    deviceId: crypto.randomUUID(),
  });

it.for([
  { lostResponse: false, finishStopSharing: () => Response.json({ ok: true }) },
  {
    lostResponse: true,
    finishStopSharing: (): Response => {
      throw new TypeError("response lost");
    },
  },
])(
  "recovers sharing-key publication after a lost response: $lostResponse",
  async ({ finishStopSharing }) => {
    const workspace = await newWorkspace(initial.bundle, initial.keys, "Shared notes");
    await currentDb().meta.put({ key: "workspaces", value: [workspace] });
    await switchWorkspace(workspace.id);
    const item = { ...createItem(), title: "preserved" };
    await save(item);
    const previousKeys = new Map(initial.keys);
    await unlockWorkspaces(previousKeys, initial.bundle, [workspace]);
    const before = requireValue(await currentDb().items.get(item.id)).item;
    expect(await decryptItem(itemKey(previousKeys, before), before)).toMatchObject(item);
    const events: SyncEvent[] = [];
    let remote = workspace;
    const fetch = routeFetch(
      {
        "/api/auth/reauth/options": () => Response.json(authOpts()),
        "/api/auth/reauth/verify": () => Response.json({ ok: true }),
        "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
        "/api/workspaces": () => Response.json([remote]),
        [`POST /api/workspaces/${workspace.id}/stop-sharing`]: (_path, init) => {
          const body = jsonBody(init);
          remote = {
            ...workspace,
            keyVersion: Number(body.baseVersion) + 1,
            access: v.parse(workspaceAccessSchema, body.access),
            metadata: v.parse(envelopeSchema, body.metadata),
          };
          return finishStopSharing();
        },
        "POST /api/sync": (_path, init) => {
          const body = v.parse(mutationSchema, jsonBody(init));
          const event = { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
          events.push(event);
          return Response.json(event);
        },
      },
      (path) => syncPullResponse(path, events),
    );
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });
    await stopSharing();
    await syncNow();
    expect(passkey.authentication).toHaveBeenCalledTimes(1);
    const publication = fetch.mock.calls.map(([path]) => path);
    expect(publication.indexOf("/api/auth/reauth/verify")).toBeLessThan(
      publication.indexOf(`/api/workspaces/${workspace.id}/stop-sharing`),
    );
    expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.keyVersion).toBe(2);
    expect(useVault.getState().items).toStrictEqual([item]);
    const row = requireValue(await currentDb().items.get(item.id));
    expect(row.item.keyVersion).toBe(2);
    await expect(
      decryptItem(requireValue(previousKeys.get(workspace.id)), row.item),
    ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
    expect(await currentDb().queue.count()).toBe(0);
    await lockVault();
    await openVault(initial.recoveryKey);
    expect(useVault.getState().items).toStrictEqual([item]);
  },
);
it("keeps local edits through cancelled reauthentication and a committed leave with a lost response", async () => {
  const workspace = {
    ...(await newWorkspace(initial.bundle, initial.keys, "Shared notes")),
    ownerId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    role: "editor" as const,
  };
  await currentDb().meta.put({ key: "workspaces", value: [workspace] });
  await switchWorkspace(workspace.id);
  const item = { ...createItem(), title: "offline edit" };
  await save(item);
  const local = await currentDb().items.get(item.id);
  const queued = await currentDb().queue.toArray();
  expect(queued).toHaveLength(1);

  const deletePath = `/api/workspaces/${workspace.id}/members/${workspace.membershipId}`;
  let workspaces: Workspace[] = [workspace];
  const fetch = routeFetch(
    {
      "/api/auth/reauth/options": () => Response.json(authOpts()),
      "/api/auth/reauth/verify": () => Response.json({ ok: true }),
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json(workspaces),
      [`DELETE ${deletePath}`]: () => {
        workspaces = [];
        throw new TypeError("response lost");
      },
    },
    (path) => syncPullResponse(path, []),
  );
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  passkey.authentication.mockRejectedValueOnce(new DOMException("Cancelled", "NotAllowedError"));
  await expect(leaveWorkspace(workspace.id, workspace.membershipId)).rejects.toThrow(
    expect.objectContaining({ name: "NotAllowedError" }),
  );
  expect(fetch.mock.calls.some(([path]) => path === deletePath)).toBe(false);
  expect(useVault.getState().workspaceId).toBe(workspace.id);

  await leaveWorkspace(workspace.id, workspace.membershipId);
  const paths = fetch.mock.calls.map(([path]) => path);
  expect(paths.indexOf("/api/auth/reauth/verify")).toBeLessThan(paths.indexOf(deletePath));
  expect(paths.lastIndexOf("/api/workspaces")).toBeGreaterThan(paths.indexOf(deletePath));
  expect(useVault.getState().workspaceId).toBe(initial.bundle.vaults[0].id);
  expect(useVault.getState().workspaces.some(({ id }) => id === workspace.id)).toBe(false);
  expect(await currentDb().items.get(item.id)).toStrictEqual(local);
  expect(await currentDb().queue.toArray()).toStrictEqual(queued);
  expect((await currentDb().meta.get("workspaces"))?.value).toContainEqual(
    expect.objectContaining({ id: workspace.id, revoked: true }),
  );
});
it.for([
  {
    mode: "register" as const,
    recoveryKey: (): string | undefined => initial.recoveryKey,
    ceremony: "registration" as const,
  },
  {
    mode: "login" as const,
    recoveryKey: (): string | undefined => undefined,
    ceremony: "authentication" as const,
  },
])(
  "connects an approved $mode session and validates the local account before syncing",
  async ({ mode, recoveryKey, ceremony }) => {
    let remoteBundle: KeyBundle = initial.bundle;
    const fetch = routeFetch({
      [`/api/auth/${mode}/options`]: () => Response.json(authOpts()),
      "/api/auth/register/verify": (_path, init) => {
        remoteBundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
        return approvedSessionResponse();
      },
      "/api/auth/login/verify": approvedSessionResponse,
      "/api/keys": () => Response.json({ bundle: remoteBundle, version: 1 }),
      "/api/workspaces": () => Response.json([]),
    });
    vi.stubGlobal("fetch", fetch);
    await connect(mode, recoveryKey());
    expect(useVault.getState()).toMatchObject({
      session: { approved: true },
      phase: "open",
      syncStatus: "同期済み",
    });
    expect((await currentDb().meta.get("userId"))?.value).toBe(initial.bundle.id);
    expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual([
      `/api/auth/${mode}/options`,
      `/api/auth/${mode}/verify`,
      "/api/keys",
      "/api/workspaces",
      "/api/sync?cursor=0",
    ]);
    expect(passkey[ceremony]).toHaveBeenCalledExactlyOnceWith({
      optionsJSON: expect.objectContaining({ challenge: "challenge" }) as unknown,
    });
  },
);
it("keeps a new pending device from reading keys or synchronizing", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(authOpts()))
    .mockResolvedValueOnce(
      Response.json({ userId: initial.bundle.id, approved: false, deviceId: crypto.randomUUID() }),
    );
  vi.stubGlobal("fetch", fetch);
  await connect("login");
  expect(useVault.getState()).toMatchObject({ session: { approved: false } });
  expect(fetch).toHaveBeenCalledTimes(2);
});
it("returns to login after a revoked session is detected, preserves local keys, and reconnects", async () => {
  useVault.setState({ session: testSession() });
  await currentDb().meta.put({ key: "userId", value: initial.bundle.id });
  const fetch = routeFetch({
    "/api/me": () => Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }),
    "/api/auth/login/options": () => Response.json(authOpts()),
    "/api/auth/login/verify": approvedSessionResponse,
    "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
    "/api/workspaces": () => Response.json([]),
  }).mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  await expect(syncNow()).rejects.toMatchObject({ status: 401 });
  expect(useVault.getState()).toMatchObject({ session: null, phase: "open" });
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
  await connect("login");
  expect(useVault.getState()).toMatchObject({
    session: { approved: true },
    syncStatus: "同期済み",
    error: "",
  });
});
it("lets an unapproved browser log out and retry without losing its local account binding", async () => {
  useVault.setState({ session: testSession(false) });
  await currentDb().meta.put({ key: "userId", value: initial.bundle.id });
  const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await disconnect();
  expect(useVault.getState()).toMatchObject({ session: null, phase: "open" });
  expect((await currentDb().meta.get("userId"))?.value).toBe(initial.bundle.id);
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
});
it("refuses erasure before requesting a challenge when local changes remain", async () => {
  const { prepareAccountErasure } = await import("./account-erasure.client");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  useVault.setState({
    session: testSession(),
    accountKind: "cloud",
    syncStatus: "同期済み",
    pending: 1,
  });
  await expect(prepareAccountErasure(initial.bundle.id)).rejects.toThrow("未同期");
  expect(fetch).not.toHaveBeenCalled();
});

it("recovers a lost erasure response with the same account receipt without a second commit", async () => {
  const {
    prepareAccountErasure,
    commitAccountErasure,
    accountErasureStatus,
    submittedAccounts,
    readErasureReceipt,
    resetAccountErasure,
  } = await import("./account-erasure.client");
  const account = initial.bundle.id;
  const workspaceIds = [crypto.randomUUID(), crypto.randomUUID()];
  const requestId = crypto.randomUUID();
  const other = crypto.randomUUID();
  useVault.setState({ session: testSession(), accountKind: "cloud", syncStatus: "同期済み" });
  const requests: string[] = [];
  const commitWorkspaceIds: unknown[] = [];
  let available = false;
  const fetch = createAccountErasureFetch({
    requestId,
    workspaceIds,
    requests,
    commitWorkspaceIds,
    isAvailable: () => available,
  });
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(prepareAccountErasure(other)).rejects.toThrow(
      "クラウド保管庫をオンラインで開いてから退会してください",
    );
    const receipt = await prepareAccountErasure(account);
    expect(await prepareAccountErasure(account)).toStrictEqual(receipt);
    expect(readErasureReceipt(other)).toBeUndefined();
    await expect(commitAccountErasure(other, workspaceIds)).rejects.toThrow(
      "退会手続きを開始してください",
    );
    await expect(commitAccountErasure(account, [])).rejects.toThrow(
      "共有ワークスペースの確認が完了していません",
    );
    await expect(commitAccountErasure(account, workspaceIds.toReversed())).rejects.toThrow(
      "処理状況",
    );
    expect(commitWorkspaceIds).toStrictEqual([workspaceIds]);
    expect(submittedAccounts()).toContain(account);
    expect(readErasureReceipt(account)?.secret).toBe(receipt.secret);
    fetch.mockResolvedValueOnce(Response.json({ error: "ERASURE_CONFLICT" }, { status: 409 }));
    await expect(prepareAccountErasure(account)).rejects.toThrow("API: 409");
    expect(readErasureReceipt(account)?.secret).toBe(receipt.secret);
    available = true;
    expect(await accountErasureStatus(account)).toStrictEqual({ status: "complete" });
    expect(requests.filter((path) => path.endsWith("/commit"))).toHaveLength(1);
    expect(submittedAccounts()).not.toContain(account);
    await expect(accountErasureStatus(account)).rejects.toThrow("照会情報");
  } finally {
    resetAccountErasure(account);
  }
});

async function setupRejectedErasure(code: string) {
  const erasure = await import("./account-erasure.client");
  const account = initial.bundle.id;
  useVault.setState({ session: testSession(), accountKind: "cloud", syncStatus: "同期済み" });
  const commits: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    createAccountErasureFetch({
      requestId: crypto.randomUUID(),
      workspaceIds: [],
      requests: [],
      commitWorkspaceIds: commits,
      isAvailable: () => false,
      rejection: code,
    }),
  );
  const first = await erasure.prepareAccountErasure(account);
  return { account, first, commits, erasure };
}

it.for(["ERASURE_NOT_AUTHORIZED", "ERASURE_CONFLICT"])(
  "allows fresh preparation after %s",
  async (code) => {
    const { account, first, erasure } = await setupRejectedErasure(code);
    try {
      await expect(erasure.commitAccountErasure(account, [])).rejects.toThrow("退会対象");
      expect(erasure.readErasureReceipt(account)).toBeUndefined();
      expect((await erasure.prepareAccountErasure(account)).secret).not.toBe(first.secret);
    } finally {
      erasure.resetAccountErasure(account);
    }
  },
);

it.for(["ERASURE_IN_PROGRESS", "CONFLICT"])("preserves the receipt after %s", async (code) => {
  const { account, first, commits, erasure } = await setupRejectedErasure(code);
  try {
    await expect(erasure.commitAccountErasure(account, [])).rejects.toThrow("処理状況");
    expect(erasure.readErasureReceipt(account)).toStrictEqual({ ...first, submitted: true });
    await expect(erasure.commitAccountErasure(account, [])).rejects.toThrow("処理状況");
    expect(commits).toHaveLength(1);
  } finally {
    erasure.resetAccountErasure(account);
  }
});

function createAccountErasureFetch({
  rejection,
  requestId,
  workspaceIds,
  requests,
  commitWorkspaceIds,
  isAvailable,
}: {
  rejection?: string;
  requestId: string;
  workspaceIds: string[];
  requests: string[];
  commitWorkspaceIds: unknown[];
  isAvailable: () => boolean;
}) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    requests.push(path);
    if (path === "/api/account/erasure/prepare") return Response.json({ requestId, workspaceIds });
    if (path === "/api/auth/erasure/options") return Response.json(authOpts());
    if (path === "/api/auth/erasure/verify") return Response.json({ ok: true });
    if (path === "/api/account/erasure/commit") {
      commitWorkspaceIds.push(jsonBody(init).workspaceIds);
      if (rejection) return Response.json({ error: rejection }, { status: 409 });
      throw new TypeError("response lost");
    }
    if (path === "/api/account/erasure/status" && isAvailable()) {
      return Response.json({ status: "complete" });
    }
    throw new TypeError("offline");
  });
}
