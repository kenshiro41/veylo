import * as v from "valibot";
import {
  type Attachment,
  type Mutation,
  type SyncEvent,
  type Workspace,
  accountPasskeysSchema,
  compromiseStatusSchema,
  attachmentSchema,
  deviceChallengeSchema,
  oobApprovalOptionsSchema,
  oobApprovalRecordSchema,
  oobApprovalReceiptSchema,
  type OobApprovalRegistration,
  deviceGrantClaimResponseSchema,
  deviceRecoverResponseSchema,
  deviceSchema,
  eventSchema,
  keyResponseSchema,
  keyVersionSchema,
  loginOptionsResponseSchema,
  passkeyRevokeResponseSchema,
  pendingWorkspaceInvitationSchema,
  pullSchema,
  reauthOptionsResponseSchema,
  registerOptionsResponseSchema,
  registrationOptionsSchema,
  sessionListSchema,
  securityEventsSchema,
  sessionSchema,
  streamPageSchema,
  workspaceInvitationPreviewSchema,
  workspaceKeyGrantResponseSchema,
  historicalCheckpointSchema,
  ownerRecoverySchema,
  workspaceMemberSchema,
  workspaceRecipientDeviceSchema,
  workspaceRotateResponseSchema,
  workspaceSchema,
} from "@veylo/shared";
import { type KeyHistorySegment, keyHistoryPageSchema } from "@veylo/shared/key-history";
import type {
  AccountDisplayNameUpdateBody,
  ApproveBody,
  AuthVerifyBody,
  ClaimGrantBody,
  InvitationTokenBody,
  KeysFenceBody,
  KeysUpdateBody,
  LoginOptionsBody,
  PasskeyAddBody,
  PasskeyOptionsBody,
  PasskeyUnlockBody,
  RecoverVerifyBody,
  RegisterOptionsBody,
  RegisterRecoveryVerifyBody,
  RegisterVerifyBody,
  SelfGrantBody,
  SyncCursor,
  SyncStreamBody,
  SyncWorkspace,
  TurnstileVerifyBody,
  WorkspaceGrantClaimBody,
  WorkspaceInvitationCreateBody,
  WorkspaceInvitationHistoryBody,
  WorkspaceJoinBody,
  WorkspaceMemberUpdateBody,
  WorkspaceRotateBody,
  WorkspaceStopSharingBody,
  WorkspaceUpdateBody,
} from "@veylo/shared/requests";
import { createAccountAvatarApi, createWorkspaceProfileApi } from "./profile-api";
import { push } from "./push";
import { shares } from "./shares";
import { get, request, type RequestOptions } from "./transport";

export {
  ApiError,
  isApiErrorCode,
  isTurnstileFailure,
  type RequestOptions,
  setTurnstileHandler,
  type TurnstileWait,
  TurnstileWaitError,
} from "./transport";

export const api = {
  v1: {
    shares,
    push,
    me: async (signal?: AbortSignal) => v.parse(sessionSchema, await get("/me", signal)),
    recordActivity: async (userId: string, deviceId: string) => {
      await request("/session/activity", { userId, deviceId });
    },
    logout: async () => {
      await request("/logout", {});
    },
    turnstile: {
      status: async (signal?: AbortSignal) => {
        await get("/turnstile/status", signal);
      },
      verify: async (body: TurnstileVerifyBody, signal?: AbortSignal) => {
        await request("/turnstile/verify", body, "POST", signal);
      },
    },
    auth: {
      login: {
        options: async (body: LoginOptionsBody) =>
          v.parse(loginOptionsResponseSchema, await request("/auth/login/options", body)),
        verify: async (body: AuthVerifyBody) =>
          v.parse(sessionSchema, await request("/auth/login/verify", body)),
      },
      register: {
        options: async (body: RegisterOptionsBody, signal?: AbortSignal) =>
          v.parse(
            registerOptionsResponseSchema,
            await request("/auth/register/options", body, "POST", signal),
          ),
        verify: async (body: RegisterVerifyBody, wait?: RequestOptions) =>
          v.parse(sessionSchema, await request("/auth/register/verify", body, "POST", wait)),
        history: async (bundleId: string, segments: KeyHistorySegment[]) => {
          await request("/auth/register/history", { bundleId, segments });
        },
      },
      reauth: {
        options: async (requestId?: string) =>
          v.parse(
            reauthOptionsResponseSchema,
            requestId
              ? await request("/auth/erasure/options", { requestId })
              : await request("/auth/reauth/options", {}),
          ),
        verify: async (body: AuthVerifyBody, requestId?: string) => {
          await request(requestId ? "/auth/erasure/verify" : "/auth/reauth/verify", body);
        },
      },
      passkeys: {
        list: async (signal?: AbortSignal) =>
          v.parse(accountPasskeysSchema, await get("/auth/passkeys", signal)),
        options: async (body: PasskeyOptionsBody) =>
          v.parse(registrationOptionsSchema, await request("/auth/passkeys/options", body)),
        verify: async (body: PasskeyAddBody) => {
          await request("/auth/passkeys/verify", body);
        },
        verifyUnlock: async (body: PasskeyUnlockBody) =>
          v.parse(keyVersionSchema, await request("/auth/passkeys/verify", body)),
        revoke: async (id: string) =>
          v.parse(
            passkeyRevokeResponseSchema,
            await request(`/auth/passkeys/${encodeURIComponent(id)}/revoke`, {}),
          ),
      },
    },
    account: {
      erasure: {
        prepare: async (expectedUserId: string) =>
          v.parse(
            v.object({ requestId: v.string(), workspaceIds: v.array(v.string()) }),
            await request("/account/erasure/prepare", { expectedUserId }),
          ),
        commit: async (body: {
          expectedUserId: string;
          requestId: string;
          workspaceIds: string[];
          confirmation: "DELETE";
          secret: string;
        }) =>
          v.parse(
            v.object({ status: v.picklist(["pending", "complete"]) }),
            await request("/account/erasure/commit", body),
          ),
        status: async (requestId: string, secret: string) =>
          v.parse(
            v.object({ status: v.picklist(["pending", "complete"]) }),
            await request("/account/erasure/status", { requestId, secret }),
          ),
      },
      compromise: {
        status: async (userId: string, signal?: AbortSignal) => {
          const status = v.parse(compromiseStatusSchema, await get("/account/compromise", signal));
          if (status && status.userId !== userId) throw new Error("復旧対象が異なります");
          return status;
        },
        start: async (expectedUserId: string) => {
          await request("/account/compromise", { expectedUserId });
        },
      },
      displayName: {
        update: async (body: AccountDisplayNameUpdateBody) => {
          await request("/account/display-name", body);
        },
      },
      avatar: createAccountAvatarApi({ get, request }),
      recoveryKey: {
        options: async () =>
          v.parse(deviceChallengeSchema, await request("/account/recovery-key/options", {})),
        verify: async (body: RegisterRecoveryVerifyBody) => {
          await request("/account/recovery-key/verify", body);
        },
      },
    },
    keys: {
      get: async (signal?: AbortSignal) => v.parse(keyResponseSchema, await get("/keys", signal)),
      history: async (vaultId: string, generation: number, signal?: AbortSignal) =>
        v.parse(
          keyHistoryPageSchema,
          await get(`/keys/history/${encodeURIComponent(vaultId)}/${generation}`, signal),
        ),
      update: async (body: KeysUpdateBody, signal?: AbortSignal) =>
        v.parse(keyVersionSchema, await request("/keys", body, "POST", signal)),
      fence: async (body: KeysFenceBody, signal?: AbortSignal) =>
        v.parse(keyResponseSchema, await request("/keys/fence", body, "POST", signal)),
    },
    devices: {
      list: async (signal?: AbortSignal) =>
        v.parse(v.array(deviceSchema), await get("/devices", signal)),
      approve: async (id: string, body: ApproveBody) => {
        await request(`/devices/${id}/approve`, body);
      },
      reject: async (id: string) => {
        await request(`/devices/${id}/reject`, {});
      },
      revoke: async (id: string, compromise = false) => {
        await request(
          `/devices/${encodeURIComponent(id)}/revoke${compromise ? "?compromise=1" : ""}`,
          {},
        );
      },
      approval: {
        options: async () =>
          v.parse(oobApprovalOptionsSchema, await request("/devices/approval/options", {})),
        register: async (body: OobApprovalRegistration) => {
          await request("/devices/approval/register", body);
        },
        cancel: async (body: {
          requestId: string;
          deviceProof: OobApprovalRegistration["deviceProof"];
        }) => {
          await request("/devices/approval/cancel", body);
        },
        read: async (requestId: string) =>
          v.parse(oobApprovalRecordSchema, await get(`/devices/approval/${requestId}`)),
        receipt: async (requestId: string) =>
          v.parse(oobApprovalReceiptSchema, await get(`/devices/approval/${requestId}/receipt`)),
      },
      grant: {
        options: async () =>
          v.parse(deviceChallengeSchema, await request("/devices/grant/options", {})),
        claim: async (body: ClaimGrantBody) =>
          v.parse(deviceGrantClaimResponseSchema, await request("/devices/grant/claim", body)),
        storeSelf: async (body: SelfGrantBody) => {
          await request("/devices/grant/self", body);
        },
      },
      recover: {
        options: async () =>
          v.parse(deviceChallengeSchema, await request("/devices/recover/options", {})),
        verify: async (body: RecoverVerifyBody) =>
          v.parse(deviceRecoverResponseSchema, await request("/devices/recover/verify", body)),
      },
    },
    sessions: {
      list: async (signal?: AbortSignal) =>
        v.parse(sessionListSchema, await get("/sessions", signal)),
      events: async (signal?: AbortSignal, page?: { before?: number; limit?: number }) => {
        const query = new URLSearchParams();
        if (page?.before !== undefined) query.set("before", String(page.before));
        if (page?.limit !== undefined) query.set("limit", String(page.limit));
        return v.parse(
          securityEventsSchema,
          await get(`/sessions/events${query.size ? `?${query}` : ""}`, signal),
        );
      },
      revokeOne: async (managementId: string) => {
        await request(`/sessions/${encodeURIComponent(managementId)}/revoke`, {});
      },
      revoke: async () => {
        await request("/sessions/revoke", {});
      },
    },
    sync: {
      replaceRevision: async (event: SyncEvent, previous: { keyVersion: number; iv: string }) =>
        v.parse(v.literal(event.cursor), await request("/sync", { event, previous }, "PUT")),
      pull: async (cursor: SyncCursor, workspaceId?: SyncWorkspace) => {
        const path = workspaceId
          ? `/sync?workspace=${workspaceId}&cursor=${cursor}`
          : `/sync?cursor=${cursor}`;
        return v.parse(pullSchema, await request(path));
      },
      stream: async ({ cursor, stream, workspaceId }: SyncStreamBody) => {
        const query = new URLSearchParams({ cursor: String(cursor), stream });
        if (workspaceId) query.set("workspace", workspaceId);
        return v.parse(streamPageSchema, await request(`/sync?${query}`));
      },
      push: async (mutation: Mutation) => v.parse(eventSchema, await request("/sync", mutation)),
    },
    files: {
      collect: async (body: { vaultId: string; cursor: number; ids: string[] }) =>
        v.parse(v.object({ removed: v.array(v.string()) }), await request("/trash/gc", body)),
      get: async (id: string, signal?: AbortSignal) =>
        v.parse(attachmentSchema, await get(`/files/${id}`, signal)),
      put: async (id: string, asset: Attachment) => {
        await request(`/files/${id}`, asset, "PUT");
      },
    },
    workspaces: {
      list: async (signal?: AbortSignal) =>
        v.parse(v.array(workspaceSchema), await get("/workspaces", signal)),
      history: async (id: string, generation: number, signal?: AbortSignal) =>
        v.parse(
          keyHistoryPageSchema,
          await get(`/workspaces/${encodeURIComponent(id)}/history/${generation}`, signal),
        ),
      create: async (workspace: Workspace) => {
        await request("/workspaces", workspace);
      },
      update: async (id: string, body: WorkspaceUpdateBody) => {
        await request(`/workspaces/${id}`, body, "PUT");
      },
      stopSharing: async (id: string, body: WorkspaceStopSharingBody) => {
        await request(`/workspaces/${id}/stop-sharing`, body);
      },
      recovery: async () =>
        v.parse(v.array(ownerRecoverySchema), await get("/workspaces/recovery")),
      recipients: async (id: string, signal?: AbortSignal) =>
        v.parse(
          v.array(workspaceRecipientDeviceSchema),
          await get(`/workspaces/${encodeURIComponent(id)}/recipients`, signal),
        ),
      checkpoint: async (id: string, generation: number) =>
        v.parse(
          historicalCheckpointSchema,
          await get(`/workspaces/${encodeURIComponent(id)}/checkpoints/${generation}`),
        ),
      rotate: async (id: string, body: WorkspaceRotateBody) =>
        v.parse(
          workspaceRotateResponseSchema,
          await request(`/workspaces/${encodeURIComponent(id)}/rotate`, body),
        ),
      grantOptions: async (id: string) =>
        v.parse(
          deviceChallengeSchema,
          await request(`/workspaces/${encodeURIComponent(id)}/grant/options`, {}),
        ),
      claimGrant: async (id: string, body: WorkspaceGrantClaimBody) =>
        v.parse(
          workspaceKeyGrantResponseSchema,
          await request(`/workspaces/${encodeURIComponent(id)}/grant`, body),
        ),
      join: async (body: WorkspaceJoinBody) => {
        await request("/workspaces/join", body);
      },
      profile: {
        update: createWorkspaceProfileApi({ get, request }).update,
      },
      members: {
        list: async (workspaceId: string, signal?: AbortSignal) =>
          v.parse(
            v.array(workspaceMemberSchema),
            await get(`/workspaces/${workspaceId}/members`, signal),
          ),
        avatar: createWorkspaceProfileApi({ get, request }).avatar,
        update: async (workspaceId: string, memberId: string, body: WorkspaceMemberUpdateBody) => {
          await request(`/workspaces/${workspaceId}/members/${memberId}`, body, "PUT");
        },
        leave: async (workspaceId: string, memberId: string) => {
          await request(
            `/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(memberId)}`,
            {},
            "DELETE",
          );
        },
      },
      invitations: {
        list: async (workspaceId: string, signal?: AbortSignal) =>
          v.parse(
            v.array(pendingWorkspaceInvitationSchema),
            await get(`/workspaces/${encodeURIComponent(workspaceId)}/invitations`, signal),
          ),
        create: async (workspaceId: string, body: WorkspaceInvitationCreateBody) => {
          await request(`/workspaces/${workspaceId}/invitations`, body);
        },
        cancel: async (workspaceId: string, invitationId: string) => {
          await request(
            `/workspaces/${encodeURIComponent(workspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
            {},
            "DELETE",
          );
        },
        preview: async (body: InvitationTokenBody) =>
          v.parse(
            workspaceInvitationPreviewSchema,
            await request("/workspaces/invitations/preview", body),
          ),
        history: async (body: WorkspaceInvitationHistoryBody) =>
          v.parse(keyHistoryPageSchema, await request("/workspaces/invitations/history", body)),
      },
    },
  },
};
