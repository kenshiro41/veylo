import * as v from "valibot";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { useVault, type VaultRuntime } from "@/application/vault-state.client";
import {
  acceptWorkspaceOffer,
  createWorkspaceOffer,
  workspaceCheckpointDigest,
  verifyWorkspaceAdmission,
} from "@veylo/crypto";
import {
  requireValue,
  admissionResponses,
  parseAdmissionResponses,
  workspaceOfferSchema,
  workspaceAdmissionSchema,
  type WorkspaceRole,
} from "@veylo/shared";
import { type VaultWorkspaces } from "./vault-workspaces.client";
import {
  receiptKey,
  loadConfirmedWorkspaceCheckpoint,
  loadStagedWorkspaceRotation,
  loadWorkspaceTrust,
} from "./workspace-trust.client";

type AdmissionRuntime = Pick<VaultRuntime, "requireStore">;
type AdmissionWorkspaces = Pick<
  VaultWorkspaces,
  "requireWorkspaceCloud" | "workspaceScope" | "rotateWorkspaceKeys"
>;

async function context(runtime: AdmissionRuntime, actions: AdmissionWorkspaces) {
  actions.requireWorkspaceCloud();
  const store = runtime.requireStore();
  const assertScope = actions.workspaceScope(store);
  const { session, bundle } = useVault.getState();
  const device = await loadDeviceIdentity(store);
  assertScope();
  if (!device || device.deviceId !== session?.deviceId || session.userId !== bundle?.id) {
    throw new Error("承認済み端末を確認してください");
  }
  return { store, device, userId: session.userId, assertScope };
}

export function createAdmissionActions(runtime: AdmissionRuntime, actions: AdmissionWorkspaces) {
  async function invite(workspaceId: string, role: WorkspaceRole) {
    const { store, device, userId, assertScope } = await context(runtime, actions);
    const previous = requireValue(await loadConfirmedWorkspaceCheckpoint(store, workspaceId));
    if (
      previous.ownerId !== userId ||
      !previous.recipients.some(
        (d) =>
          d.userId === userId &&
          d.deviceId === device.deviceId &&
          d.keyFingerprint === device.fingerprint,
      )
    ) {
      throw new Error("照合済みの所有者端末が必要です");
    }
    const staged = await loadStagedWorkspaceRotation(store, workspaceId);
    const previousCheckpointDigest = await workspaceCheckpointDigest(previous);
    assertScope();
    if (staged) {
      const admission = staged.checkpoint.admission;
      if (!admission) throw new Error("未確定の共有鍵更新を先に完了してください");
      return {
        offer: admission.offer,
        responses: admissionResponses(admission)
          .map((response) => JSON.stringify(response))
          .join("\n"),
      };
    }
    const workspace = useVault.getState().workspaces.find((entry) => entry.id === workspaceId);
    if (!workspace || workspace.rotationPending || workspace.keyPending) {
      throw new Error("共有鍵を更新してから参加者を招待してください");
    }
    const offer = createWorkspaceOffer({
      workspaceId,
      ownerId: userId,
      ownerDeviceId: device.deviceId,
      ownerKeyFingerprint: device.fingerprint,
      role,
      previousCheckpointDigest,
    });
    return { offer, responses: "" };
  }

  const respond = (input: string) => respondToOffer(runtime, actions, input);
  async function approve(issued: string, response: string, recoveryKey?: string) {
    const admission = parseAdmissionResponses(response);
    const { offer } = admission;
    const { store, device, userId, assertScope } = await context(runtime, actions);
    const previous = requireValue(await loadConfirmedWorkspaceCheckpoint(store, offer.workspaceId));
    const baseDigest = await workspaceCheckpointDigest(previous);
    const pins = await loadWorkspaceTrust(store, offer.workspaceId);
    const mismatch = admissionResponses(admission).some(({ recipient }) => {
      const pin = pins[recipient.deviceId];
      return (
        pin && (pin.userId !== recipient.userId || pin.keyFingerprint !== recipient.keyFingerprint)
      );
    });
    if (
      JSON.stringify(offer) !== issued ||
      userId !== offer.ownerId ||
      device.deviceId !== offer.ownerDeviceId ||
      device.fingerprint !== offer.ownerKeyFingerprint ||
      baseDigest !== offer.previousCheckpointDigest ||
      mismatch ||
      !(await verifyWorkspaceAdmission(admission))
    ) {
      throw new Error("参加要求または相手の端末鍵が一致しません");
    }
    assertScope();
    const approval = { baseDigest, removedIds: [], roster: previous, admission };
    await actions.rotateWorkspaceKeys(offer.workspaceId, approval, recoveryKey);
  }
  return { invite, respond, approve };
}

async function respondToOffer(
  runtime: AdmissionRuntime,
  actions: AdmissionWorkspaces,
  input: string,
) {
  const offer = v.parse(workspaceOfferSchema, JSON.parse(input));
  const { store, device, userId, assertScope } = await context(runtime, actions);
  const admission = await acceptWorkspaceOffer(offer, userId, device);
  return store.transaction("rw", store.meta, async () => {
    assertScope();
    const pin = (await loadWorkspaceTrust(store, offer.workspaceId))[offer.ownerDeviceId];
    if (pin && (pin.userId !== offer.ownerId || pin.keyFingerprint !== offer.ownerKeyFingerprint)) {
      throw new Error("所有者の端末鍵が一致しません");
    }
    const key = receiptKey(offer.workspaceId, offer.requestId);
    const current = v.parse(
      v.optional(workspaceAdmissionSchema),
      (await store.meta.get(key))?.value,
    );
    if (
      current &&
      (JSON.stringify(current.offer) !== JSON.stringify(offer) ||
        JSON.stringify(current.recipient) !== JSON.stringify(admission.recipient))
    ) {
      throw new Error("同じ参加要求に異なる内容が指定されています");
    }
    if (!current) await store.meta.put({ key, value: admission });
    assertScope();
    return JSON.stringify(current ?? admission);
  });
}
