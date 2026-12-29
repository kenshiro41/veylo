import * as v from "valibot";
import { vi } from "vite-plus/test";
import {
  type DeviceKeyGrant,
  deviceKeyGrantSchema,
  envelopeSchema,
  type KeyBundle,
  type SyncEvent,
  type Workspace,
  mutationSchema,
  keyBundleSchema,
  recordSchema,
  requireValue,
  workspaceAccessSchema,
  workspaceSchema,
} from "@veylo/shared";
import { keysFenceSchema } from "@veylo/shared/requests";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody } from "../../../../../tests/fixtures/http";
import { nativeFetch, regOptions } from "./vault-device-keys.fixture";

export type CloudStubState = {
  bundle: KeyBundle;
  version: number;
  devices: Record<string, unknown>[];
  grants: Map<string, DeviceKeyGrant>;
  events: SyncEvent[];
  workspaces: Workspace[];
  files: Map<string, unknown>;
  activeDeviceId: string;
  nextKeysPostError?: Response;
  nextSyncError?: Error;
};

function stubSyncPost(state: CloudStubState, init?: RequestInit) {
  if (state.nextSyncError) {
    const err = state.nextSyncError;
    state.nextSyncError = undefined;
    throw err;
  }
  const mutation = v.parse(mutationSchema, jsonBody(init));
  const vault = state.bundle.vaults[0];
  if (mutation.item.vaultId === vault.id && mutation.item.keyVersion !== vault.keyVersion) {
    return Response.json({ error: "KEY_REFRESH_REQUIRED" }, { status: 422 });
  }
  const latest = state.events.toReversed().find((e) => e.item.id === mutation.item.id);
  if (latest && mutation.baseVersion !== latest.version) {
    return Response.json({ item: latest.item, version: latest.version }, { status: 409 });
  }
  const event: SyncEvent = {
    item: mutation.item,
    mutationId: mutation.id,
    version: mutation.baseVersion + 1,
    cursor: state.events.length + 1,
  };
  state.events.push(event);
  return Response.json(event);
}

function stubFiles(state: CloudStubState, path: string, init?: RequestInit) {
  const id = path.slice("/api/files/".length);
  if (init?.method !== "PUT") {
    const stored = state.files.get(id);
    return stored ? Response.json(stored) : Response.json({ error: "NOT_FOUND" }, { status: 404 });
  }
  const body = v.parse(recordSchema, jsonBody(init));
  const vault = state.bundle.vaults[0];
  if (body.vaultId === vault.id && Number(body.keyVersion) !== vault.keyVersion) {
    return Response.json({ error: "KEY_REFRESH_REQUIRED" }, { status: 422 });
  }
  state.files.set(id, body);
  return Response.json({ id });
}

function stubKeysPost(state: CloudStubState, init?: RequestInit) {
  if (state.nextKeysPostError) {
    const res = state.nextKeysPostError;
    state.nextKeysPostError = undefined;
    return res;
  }
  const body = jsonBody(init);
  if (Number(body.baseVersion) !== state.version) {
    return Response.json({ error: "KEY_CONFLICT" }, { status: 409 });
  }
  state.bundle = v.parse(keyBundleSchema, body.bundle);
  state.version++;
  for (const grant of v.parse(v.array(deviceKeyGrantSchema), body.grants ?? [])) {
    state.grants.set(grant.targetDeviceId, grant);
  }
  return Response.json({ version: state.version });
}

function stubKeysFence(state: CloudStubState, init?: RequestInit) {
  const { baseVersion } = v.parse(keysFenceSchema, jsonBody(init));
  if (state.version === baseVersion) state.version++;
  return Response.json({ bundle: state.bundle, version: state.version });
}

function stubWorkspaces(state: CloudStubState, init?: RequestInit) {
  if (init?.method !== "POST") return Response.json(state.workspaces);
  const w = jsonBody(init);
  state.workspaces.push(
    v.parse(workspaceSchema, {
      ...w,
      keyVersion: 1,
      role: "editor",
      access: v.parse(workspaceAccessSchema, w.access),
    }),
  );
  return Response.json(state.workspaces.at(-1), { status: 201 });
}

function stubRegisterVerify(state: CloudStubState, init?: RequestInit) {
  state.bundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
  const grant = jsonBody(init).deviceGrant;
  if (grant) state.grants.set(state.activeDeviceId, v.parse(deviceKeyGrantSchema, grant));
  return Response.json({
    userId: state.bundle.id,
    deviceId: state.activeDeviceId,
    approved: true,
  });
}

function stubWorkspaceRename(state: CloudStubState, path: string, init?: RequestInit) {
  const id = path.slice("/api/workspaces/".length);
  const metadata = v.parse(envelopeSchema, jsonBody(init).metadata);
  const existing = state.workspaces.some((w) => w.id === id);
  state.workspaces = existing
    ? state.workspaces.map((w) => (w.id === id ? { ...w, metadata } : w))
    : [...state.workspaces, { id, ownerId: state.bundle.id, metadata }];
  return Response.json({ ok: true });
}

function stubSyncPull(state: CloudStubState, path: string) {
  const workspace = new URL(path, "http://localhost").searchParams.get("workspace");
  const vaultId = workspace ?? state.bundle.vaults[0].id;
  return syncPullResponse(
    path,
    state.events.filter((e) => e.item.vaultId === vaultId),
  );
}

function stubDynamicRoute(
  state: CloudStubState,
  path: string,
  init: RequestInit | undefined,
  routes: Map<string, (init?: RequestInit) => Response | Promise<Response>>,
) {
  if (path.endsWith("/options")) return Response.json(regOptions(state.activeDeviceId));
  if (path.startsWith("/api/files/")) return stubFiles(state, path, init);
  if (path.startsWith(`/api/workspaces/${state.bundle.vaults[0].id}`) && init?.method === "PUT") {
    return stubWorkspaceRename(state, path, init);
  }
  return routes.get(path)?.(init) ?? stubSyncPull(state, path);
}

export function createCloudStub(state: CloudStubState) {
  const routes = new Map<string, (init?: RequestInit) => Response | Promise<Response>>([
    ["/api/auth/register/verify", (init) => stubRegisterVerify(state, init)],
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    [
      "/api/keys",
      (init) =>
        init?.method === "POST"
          ? stubKeysPost(state, init)
          : Response.json({ bundle: state.bundle, version: state.version }),
    ],
    ["/api/keys/fence", (init) => stubKeysFence(state, init)],
    ["/api/sync", (init) => stubSyncPost(state, init)],
    ["/api/devices", () => Response.json(state.devices)],
    [
      "/api/devices/grant/claim",
      () => {
        const approver = state.devices[0];
        const target = requireValue(state.devices.find((d) => d.id === state.activeDeviceId));
        return Response.json({
          grant: requireValue(state.grants.get(state.activeDeviceId)),
          approverSignPublicKey: String(approver.signPublicKey),
          recoveryPublicKey: null,
          targetSignPublicKey: String(target.signPublicKey),
          targetEncryptPublicKey: String(target.encryptPublicKey),
        });
      },
    ],
    [
      "/api/auth/login/verify",
      () =>
        Response.json({ userId: state.bundle.id, deviceId: state.activeDeviceId, approved: true }),
    ],
    [
      "/api/me",
      () =>
        Response.json({ userId: state.bundle.id, deviceId: state.activeDeviceId, approved: true }),
    ],
    ["/api/workspaces", (init) => stubWorkspaces(state, init)],
  ]);
  return vi.fn(async (path: string, init?: RequestInit): Promise<Response> =>
    path.startsWith("blob:")
      ? nativeFetch(path, init)
      : stubDynamicRoute(state, path, init, routes),
  );
}

export function emptyCloudState(dev1: string): CloudStubState {
  const placeholder = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };
  return {
    bundle: v.parse(keyBundleSchema, {
      v: 1,
      id: crypto.randomUUID(),
      kdf: null,
      vaults: [
        {
          id: crypto.randomUUID(),
          kind: "notes",
          keyVersion: 1,
          previous: [],
          master: placeholder,
          recovery: placeholder,
        },
      ],
      passkeyAccess: { v: 1, keyVersion: 1, recovery: placeholder, credentials: [] },
    }),
    version: 1,
    devices: [],
    grants: new Map(),
    events: [],
    workspaces: [],
    files: new Map(),
    activeDeviceId: dev1,
  };
}
