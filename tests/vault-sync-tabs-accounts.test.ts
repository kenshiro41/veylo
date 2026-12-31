import * as v from "valibot";
import { assert, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  checkApproval,
  closeAccountStore,
  connect,
  lockVault,
  openVault,
  save,
  syncNow,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import { mutationSchema, type SyncEvent } from "../packages/shared/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { jsonBody, routeFetch } from "./fixtures/http";
import { testSession } from "./fixtures/session";
import { currentDb, registerFixtureHooks, initial } from "./vault.fixture";

registerFixtureHooks();

it("handles BroadcastChannel lock during sync without committing remote pull", async () => {
  const item = createItem();
  await save(item);
  const stored = await currentDb().items.get(item.id);
  assert(stored, "Expected saved item in IndexedDB");
  await currentDb().queue.clear();

  let releasePull!: () => void;
  const blocked = new Promise<void>((resolve) => {
    releasePull = resolve;
  });
  const pullState = { entered: false };
  vi.stubGlobal("fetch", createBlockedPullFetch(pullState, blocked, stored.item));
  useVault.setState({ session: testSession() });
  const syncing = syncNow();
  await expect.poll(() => pullState.entered).toBe(true);
  const channel = new BroadcastChannel("veylo-vault");
  const tellPeer = channel.postMessage.bind(channel);
  try {
    tellPeer("lock");
    await expect.poll(() => useVault.getState().phase).toBe("locked");
  } finally {
    releasePull();
    await expect(syncing).rejects.toThrow("ロック");
    channel.close();
  }
  expect(await currentDb().meta.get("cursor")).toBeUndefined();
});

it("clears unbundled accountId when BroadcastChannel session change hits expired session", async () => {
  await lockVault();
  await currentDb().meta.delete("bundle");
  await currentDb().meta.delete("pendingKeys");
  useVault.setState({
    bundle: undefined,
    pendingKeys: undefined,
    phase: "setup",
    session: testSession(),
    accountId: initial.bundle.id,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: "SESSION_EXPIRED" }, { status: 401 })),
  );
  const channel = new BroadcastChannel("veylo-vault");
  onTestFinished(() => channel.close());
  const tellPeer = channel.postMessage.bind(channel);
  tellPeer("session");
  await expect.poll(() => useVault.getState().session).toBeNull();
  expect(useVault.getState().accountId).toBeUndefined();
});

it("switches safely across Account A -> rejected Account B -> Account A while preserving A outbox", async () => {
  const accountA = initial.bundle.id;
  const deviceA = crypto.randomUUID();
  const accountB = crypto.randomUUID();
  const deviceB = crypto.randomUUID();
  const itemA = { ...createItem(), title: "Account A draft" };
  await save(itemA);

  let activeCloudUser: string | null = accountA;
  const eventsA: SyncEvent[] = [];
  vi.stubGlobal(
    "fetch",
    createAccountSwitchFetch({
      getUser: () => activeCloudUser,
      clearUser: () => {
        activeCloudUser = null;
      },
      devices: { [accountA]: deviceA, [accountB]: deviceB },
      eventsA,
    }),
  );

  expect(await checkApproval()).toBe(true);
  await currentDb().queue.clear();
  await save(itemA);
  const retainedId = (await currentDb().queue.toArray())[0].id;

  activeCloudUser = accountB;
  await expect(checkApproval()).rejects.toThrow("別のアカウント");
  expect(useVault.getState().session).toBeNull();
  expect((await currentDb().queue.toArray())[0].id).toBe(retainedId);

  activeCloudUser = accountA;
  await expect(checkApproval()).resolves.toBe(true);
  expect(useVault.getState().session?.userId).toBe(accountA);
  expect(eventsA.at(-1)?.mutationId).toBe(retainedId);
  expect(await currentDb().queue.count()).toBe(0);
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items).toStrictEqual([itemA]);
});

it("handles unbundled Account A -> Account B -> Account A session transitions cleanly", async () => {
  await lockVault();
  closeAccountStore();
  useVault.setState({ bundle: undefined, phase: "setup", accountId: undefined });
  const accountA = crypto.randomUUID();
  const accountB = crypto.randomUUID();
  let serverUser: string | null = accountA;
  vi.stubGlobal(
    "fetch",
    createUnbundledSessionFetch(() => serverUser),
  );
  expect(await checkApproval()).toBe(false);
  expect(useVault.getState().accountId).toBe(accountA);
  serverUser = null;
  expect(await checkApproval()).toBe(false);
  closeAccountStore();
  useVault.setState({ accountId: undefined });
  serverUser = accountB;
  expect(await checkApproval()).toBe(false);
  expect(useVault.getState().accountId).toBe(accountB);
  expect(useVault.getState().session?.userId).toBe(accountB);
  serverUser = null;
  expect(await checkApproval()).toBe(false);
  closeAccountStore();
  useVault.setState({ accountId: undefined });
  serverUser = accountA;
  expect(await checkApproval()).toBe(false);
  expect(useVault.getState().accountId).toBe(accountA);
  await expect(connect("login")).rejects.toThrow(
    expect.objectContaining({ name: "InvalidCharacterError" }),
  );
});

function createAccountSwitchFetch(options: {
  getUser: () => string | null;
  clearUser: () => void;
  devices: Record<string, string>;
  eventsA: SyncEvent[];
}) {
  return routeFetch(
    {
      "/api/me": () => meResponse(options.getUser(), options.devices),
      "/api/logout": () => {
        options.clearUser();
        return Response.json({ ok: true });
      },
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json([]),
      "POST /api/sync": (_path, init) => {
        const m = v.parse(mutationSchema, jsonBody(init));
        const ev = syncEvent(m.item, m.baseVersion + 1, options.eventsA.length + 1);
        options.eventsA.push(ev);
        return Response.json(ev);
      },
    },
    (path) => syncPullResponse(path, options.eventsA),
  );
}

function meResponse(userId: string | null, devices: Record<string, string>) {
  if (!userId) return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 });
  return Response.json({ userId, deviceId: devices[userId], approved: true });
}

function createBlockedPullFetch(
  state: { entered: boolean },
  blocked: Promise<void>,
  item: SyncEvent["item"],
) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json([]),
    },
    async (path) => {
      state.entered = true;
      await blocked;
      return syncPullResponse(path, [syncEvent(item, 1, 1)]);
    },
  );
}

const unbundledOptionsResponse = () =>
  Response.json({ challenge: "c", deviceId: crypto.randomUUID() });

function createUnbundledSessionFetch(getUser: () => string | null) {
  return routeFetch(
    {
      "/api/me": () => {
        const user = getUser();
        if (!user) return Response.json({ error: "AUTH_REQUIRED" }, { status: 401 });
        return Response.json({
          userId: user,
          deviceId: crypto.randomUUID(),
          approved: false,
        });
      },
      "/api/auth/login/options": unbundledOptionsResponse,
      "/api/auth/register/options": unbundledOptionsResponse,
      "/api/devices/approval/options": unbundledOptionsResponse,
    },
    () => Response.json({ ok: true }),
  );
}
