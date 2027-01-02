import * as v from "valibot";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  acceptWorkspaceOffer,
  createWorkspaceOffer,
  generateDeviceKeyPair,
  workspaceCheckpointDigest,
  verifyWorkspaceAdmission,
  type DeviceKeyPair,
} from "@veylo/crypto";
import type * as CryptoMod from "@veylo/crypto";
import {
  WORKSPACE_GRANT_SUITE,
  workspaceAdmissionSchema,
  type WorkspaceCheckpoint,
} from "@veylo/shared";
import { LocalStore } from "@veylo/storage";

const {
  loadDeviceIdentityMock,
  loadConfirmedCheckpointMock,
  loadStagedRotationMock,
  loadWorkspaceTrustMock,
} = vi.hoisted(() => ({
  loadDeviceIdentityMock: vi.fn(),
  loadConfirmedCheckpointMock: vi.fn(),
  loadStagedRotationMock: vi.fn(),
  loadWorkspaceTrustMock: vi.fn(),
}));

vi.mock("@/application/devices/device-identity.client", () => ({
  loadDeviceIdentity: loadDeviceIdentityMock,
}));

vi.mock("@veylo/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof CryptoMod>();
  return {
    ...actual,
    workspaceCheckpointDigest: vi.fn(),
    verifyWorkspaceAdmission: vi.fn(),
  };
});

vi.mock("./workspace-trust.client", () => ({
  receiptKey: (workspaceId: string, requestId: string) => `receipt:${workspaceId}:${requestId}`,
  loadConfirmedWorkspaceCheckpoint: loadConfirmedCheckpointMock,
  loadStagedWorkspaceRotation: loadStagedRotationMock,
  loadWorkspaceTrust: loadWorkspaceTrustMock,
}));

import { useVault } from "@/application/vault-state.client";
import { createAdmissionActions } from "./workspace-admission.client";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const OWNER_ID = "22222222-2222-4222-8222-222222222222";
const GUEST_ID = "44444444-4444-4444-8444-444444444444";
const DIGEST = "c".repeat(43);

let ownerDevice: DeviceKeyPair;
let guestDevice: DeviceKeyPair;
let store: LocalStore;

function makeCheckpoint(): WorkspaceCheckpoint {
  return {
    v: 1,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId: WORKSPACE_ID,
    ownerId: OWNER_ID,
    ownerDeviceId: ownerDevice.deviceId,
    ownerSignPublicKey: ownerDevice.signPublicKey,
    ownerEncryptPublicKey: ownerDevice.encryptPublicKey,
    ownerKeyFingerprint: ownerDevice.fingerprint,
    keyVersion: 2,
    historyDigest: DIGEST,
    previousCheckpointDigest: null,
    rotationId: "88888888-8888-4888-8888-888888888888",
    metadata: { v: 1, iv: "A".repeat(16), data: "B".repeat(32) },
    removedMembershipIds: [],
    members: [],
    recipients: [
      {
        membershipId: "77777777-7777-4777-8777-777777777777",
        userId: OWNER_ID,
        deviceId: ownerDevice.deviceId,
        role: "editor",
        signPublicKey: ownerDevice.signPublicKey,
        encryptPublicKey: ownerDevice.encryptPublicKey,
        keyFingerprint: ownerDevice.fingerprint,
      },
    ],
    rotatedAt: 1,
    signature: "A".repeat(86),
  };
}

function createHarness() {
  const rotateWorkspaceKeys = vi.fn(async () => {});
  const runtime = {
    requireStore: vi.fn(() => store),
  };
  const actions = {
    requireWorkspaceCloud: vi.fn(),
    workspaceScope: vi.fn(() => vi.fn()),
    rotateWorkspaceKeys,
  };
  return { runtime, actions, rotateWorkspaceKeys };
}

const initialVaultState = useVault.getState();

beforeEach(async () => {
  vi.clearAllMocks();
  store = new LocalStore(`workspace-admission-test-${crypto.randomUUID()}`);
  ownerDevice = await generateDeviceKeyPair("33333333-3333-4333-8333-333333333333");
  guestDevice = await generateDeviceKeyPair("55555555-5555-4555-8555-555555555555");
  useVault.setState({
    ...initialVaultState,
    session: {
      userId: OWNER_ID,
      deviceId: ownerDevice.deviceId,
      approved: true,
    },
    bundle: {
      v: 1,
      id: OWNER_ID,
      kdf: null,
      vaults: [],
    },
    workspaces: [
      {
        id: WORKSPACE_ID,
        name: "Team",
        ownerId: OWNER_ID,
        role: "editor",
        keyVersion: 1,
        keyPending: false,
        rotationPending: false,
        metadata: { v: 1, iv: "A".repeat(16), data: "B".repeat(32) },
      },
    ],
  });
  loadDeviceIdentityMock.mockResolvedValue(ownerDevice);
  loadConfirmedCheckpointMock.mockResolvedValue(makeCheckpoint());
  loadStagedRotationMock.mockResolvedValue(undefined);
  loadWorkspaceTrustMock.mockResolvedValue({});
  vi.mocked(workspaceCheckpointDigest).mockResolvedValue(DIGEST);
  vi.mocked(verifyWorkspaceAdmission).mockResolvedValue(true);
});

afterEach(async () => {
  useVault.setState(initialVaultState);
  await store.delete();
});

it("invites a member when workspace is ready, or returns staged admission, and rejects invalid states", async () => {
  const { runtime, actions } = createHarness();
  const admission = createAdmissionActions(runtime, actions);

  // Happy path: creates a fresh offer
  const result = await admission.invite(WORKSPACE_ID, "editor");
  expect(result.offer.workspaceId).toBe(WORKSPACE_ID);
  expect(result.offer.ownerDeviceId).toBe(ownerDevice.deviceId);
  expect(result.responses).toBe("");

  // Staged rotation WITH admission returns existing offer + serialized responses
  const stagedAdmission = await acceptWorkspaceOffer(result.offer, GUEST_ID, guestDevice);
  loadStagedRotationMock.mockResolvedValueOnce({
    checkpoint: { ...makeCheckpoint(), admission: stagedAdmission },
  });
  const resumed = await admission.invite(WORKSPACE_ID, "editor");
  expect(resumed.offer).toStrictEqual(stagedAdmission.offer);
  expect(resumed.responses).toBe(JSON.stringify(stagedAdmission));

  // Staged rotation WITHOUT admission throws
  loadStagedRotationMock.mockResolvedValueOnce({
    checkpoint: makeCheckpoint(),
  });
  await expect(admission.invite(WORKSPACE_ID, "editor")).rejects.toThrow(
    "未確定の共有鍵更新を先に完了してください",
  );

  // Workspace with rotationPending throws
  useVault.setState({
    workspaces: [
      {
        ...useVault.getState().workspaces[0],
        rotationPending: true,
      },
    ],
  });
  await expect(admission.invite(WORKSPACE_ID, "editor")).rejects.toThrow(
    "共有鍵を更新してから参加者を招待してください",
  );

  // Unverified owner device throws
  loadDeviceIdentityMock.mockResolvedValueOnce({
    ...ownerDevice,
    fingerprint: "f".repeat(43),
  });
  await expect(admission.invite(WORKSPACE_ID, "editor")).rejects.toThrow(
    "照合済みの所有者端末が必要です",
  );

  // Device mismatch with session throws
  loadDeviceIdentityMock.mockResolvedValueOnce(null);
  await expect(admission.invite(WORKSPACE_ID, "editor")).rejects.toThrow(
    "承認済み端末を確認してください",
  );
});

it("responds to an offer, persists receipt idempotently, and rejects owner pin or receipt conflicts", async () => {
  const { runtime, actions } = createHarness();
  const admission = createAdmissionActions(runtime, actions);
  const offer = createWorkspaceOffer({
    workspaceId: WORKSPACE_ID,
    ownerId: OWNER_ID,
    ownerDeviceId: ownerDevice.deviceId,
    ownerKeyFingerprint: ownerDevice.fingerprint,
    role: "editor",
    previousCheckpointDigest: DIGEST,
  });

  // Switch active session to guest
  useVault.setState({
    session: { userId: GUEST_ID, deviceId: guestDevice.deviceId, approved: true },
    bundle: { v: 1, id: GUEST_ID, kdf: null, vaults: [] },
  });
  loadDeviceIdentityMock.mockResolvedValue(guestDevice);

  // First response saves receipt
  const first = await admission.respond(JSON.stringify(offer));
  const parsed = v.parse(workspaceAdmissionSchema, JSON.parse(first));
  expect(parsed.recipient.keyFingerprint).toBe(guestDevice.fingerprint);
  const key = `receipt:${WORKSPACE_ID}:${offer.requestId}`;
  expect(await store.meta.get(key)).toBeDefined();

  // Repeated identical response returns saved receipt without overwriting
  const second = await admission.respond(JSON.stringify(offer));
  expect(second).toBe(first);

  // Conflicting receipt throws
  await store.meta.put({
    key,
    value: {
      ...parsed,
      recipient: { ...parsed.recipient, keyFingerprint: "9".repeat(43) },
    },
  });
  await expect(admission.respond(JSON.stringify(offer))).rejects.toThrow(
    "同じ参加要求に異なる内容が指定されています",
  );

  // Mismatched owner pin throws
  loadWorkspaceTrustMock.mockResolvedValueOnce({
    [ownerDevice.deviceId]: { userId: OWNER_ID, keyFingerprint: "0".repeat(43) },
  });
  await expect(admission.respond(JSON.stringify(offer))).rejects.toThrow(
    "所有者の端末鍵が一致しません",
  );
});

it("approves valid admission and rejects mismatched offer, pin, or invalid signature", async () => {
  const { runtime, actions, rotateWorkspaceKeys } = createHarness();
  const admission = createAdmissionActions(runtime, actions);
  const offer = createWorkspaceOffer({
    workspaceId: WORKSPACE_ID,
    ownerId: OWNER_ID,
    ownerDeviceId: ownerDevice.deviceId,
    ownerKeyFingerprint: ownerDevice.fingerprint,
    role: "editor",
    previousCheckpointDigest: DIGEST,
  });
  const response = await acceptWorkspaceOffer(offer, GUEST_ID, guestDevice);

  // Happy path
  await admission.approve(JSON.stringify(offer), JSON.stringify(response), "rk-1");
  expect(rotateWorkspaceKeys).toHaveBeenCalledWith(
    WORKSPACE_ID,
    expect.objectContaining({
      baseDigest: DIGEST,
      removedIds: [],
      admission: response,
    }),
    "rk-1",
  );

  // Offer mismatch
  await expect(admission.approve("{}", JSON.stringify(response))).rejects.toThrow(
    "参加要求または相手の端末鍵が一致しません",
  );

  // Recipient pin mismatch
  loadWorkspaceTrustMock.mockResolvedValueOnce({
    [guestDevice.deviceId]: { userId: GUEST_ID, keyFingerprint: "0".repeat(43) },
  });
  await expect(admission.approve(JSON.stringify(offer), JSON.stringify(response))).rejects.toThrow(
    "参加要求または相手の端末鍵が一致しません",
  );

  // Signature verification failure
  vi.mocked(verifyWorkspaceAdmission).mockResolvedValueOnce(false);
  await expect(admission.approve(JSON.stringify(offer), JSON.stringify(response))).rejects.toThrow(
    "参加要求または相手の端末鍵が一致しません",
  );
});
