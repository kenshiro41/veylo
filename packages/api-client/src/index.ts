import * as vb from "valibot";
import {
  type Attachment,
  type Mutation,
  type Workspace,
  accountPasskeysSchema,
  attachmentSchema,
  deviceChallengeSchema,
  deviceGrantClaimResponseSchema,
  deviceRecoverResponseSchema,
  deviceSchema,
  eventSchema,
  keyResponseSchema,
  keyVersionSchema,
  loginOptionsResponseSchema,
  passkeyRevokeResponseSchema,
  pullSchema,
  reauthOptionsResponseSchema,
  registerOptionsResponseSchema,
  registrationOptionsSchema,
  sessionListSchema,
  sessionSchema,
  streamPageSchema,
  workspaceInvitationPreviewSchema,
  workspaceMemberSchema,
  workspaceSchema,
} from "@veylo/shared";
import type {
  ApproveBody,
  AuthVerifyBody,
  ClaimGrantBody,
  InvitationTokenBody,
  KeysUpdateBody,
  LoginOptionsBody,
  PasskeyAddBody,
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
  WorkspaceInvitationCreateBody,
  WorkspaceJoinBody,
  WorkspaceMemberUpdateBody,
  WorkspaceStopSharingBody,
  WorkspaceUpdateBody,
} from "@veylo/shared/requests";
import { ApiError, get, request, setTurnstileHandler } from "./transport";

export { ApiError, setTurnstileHandler };

export const api = {
  v1: {
    me: async (signal?: AbortSignal) => vb.parse(sessionSchema, await get("/me", signal)),
    logout: async () => {
      await request("/logout", {});
    },
    turnstile: {
      status: async (signal?: AbortSignal) => {
        await get("/turnstile/status", signal);
      },
      verify: async (body: TurnstileVerifyBody) => {
        await request("/turnstile/verify", body);
      },
    },
    auth: {
      login: {
        options: async (body: LoginOptionsBody) =>
          vb.parse(loginOptionsResponseSchema, await request("/auth/login/options", body)),
        verify: async (body: AuthVerifyBody) =>
          vb.parse(sessionSchema, await request("/auth/login/verify", body)),
      },
      register: {
        options: async (body: RegisterOptionsBody) =>
          vb.parse(registerOptionsResponseSchema, await request("/auth/register/options", body)),
        verify: async (body: RegisterVerifyBody) =>
          vb.parse(sessionSchema, await request("/auth/register/verify", body)),
      },
      reauth: {
        options: async () =>
          vb.parse(reauthOptionsResponseSchema, await request("/auth/reauth/options", {})),
        verify: async (body: AuthVerifyBody) => {
          await request("/auth/reauth/verify", body);
        },
      },
      passkeys: {
        list: async (signal?: AbortSignal) =>
          vb.parse(accountPasskeysSchema, await get("/auth/passkeys", signal)),
        options: async () =>
          vb.parse(registrationOptionsSchema, await request("/auth/passkeys/options", {})),
        verify: async (body: PasskeyAddBody) => {
          await request("/auth/passkeys/verify", body);
        },
        verifyUnlock: async (body: PasskeyUnlockBody) =>
          vb.parse(keyVersionSchema, await request("/auth/passkeys/verify", body)),
        revoke: async (id: string) =>
          vb.parse(
            passkeyRevokeResponseSchema,
            await request(`/auth/passkeys/${encodeURIComponent(id)}/revoke`, {}),
          ),
      },
    },
    account: {
      recoveryKey: {
        options: async () =>
          vb.parse(deviceChallengeSchema, await request("/account/recovery-key/options", {})),
        verify: async (body: RegisterRecoveryVerifyBody) => {
          await request("/account/recovery-key/verify", body);
        },
      },
    },
    keys: {
      get: async (signal?: AbortSignal) => vb.parse(keyResponseSchema, await get("/keys", signal)),
      update: async (body: KeysUpdateBody) => vb.parse(keyVersionSchema, await request("/keys", body)),
    },
    devices: {
      list: async (signal?: AbortSignal) =>
        vb.parse(vb.array(deviceSchema), await get("/devices", signal)),
      approve: async (id: string, body: ApproveBody) => {
        await request(`/devices/${id}/approve`, body);
      },
      reject: async (id: string) => {
        await request(`/devices/${id}/reject`, {});
      },
      revoke: async (id: string) => {
        await request(`/devices/${id}/revoke`, {});
      },
      grant: {
        options: async () =>
          vb.parse(deviceChallengeSchema, await request("/devices/grant/options", {})),
        claim: async (body: ClaimGrantBody) =>
          vb.parse(deviceGrantClaimResponseSchema, await request("/devices/grant/claim", body)),
        storeSelf: async (body: SelfGrantBody) => {
          await request("/devices/grant/self", body);
        },
      },
      recover: {
        options: async () =>
          vb.parse(deviceChallengeSchema, await request("/devices/recover/options", {})),
        verify: async (body: RecoverVerifyBody) =>
          vb.parse(deviceRecoverResponseSchema, await request("/devices/recover/verify", body)),
      },
    },
    sessions: {
      list: async (signal?: AbortSignal) => vb.parse(sessionListSchema, await get("/sessions", signal)),
      revoke: async () => {
        await request("/sessions/revoke", {});
      },
    },
    sync: {
      pull: async (cursor: SyncCursor, workspaceId?: SyncWorkspace) => {
        const path = workspaceId
          ? `/sync?workspace=${workspaceId}&cursor=${cursor}`
          : `/sync?cursor=${cursor}`;
        return vb.parse(pullSchema, await request(path));
      },
      stream: async ({ cursor, stream, workspaceId }: SyncStreamBody) => {
        const query = new URLSearchParams({ cursor: String(cursor), stream });
        if (workspaceId) query.set("workspace", workspaceId);
        return vb.parse(streamPageSchema, await request(`/sync?${query}`));
      },
      push: async (mutation: Mutation) => vb.parse(eventSchema, await request("/sync", mutation)),
    },
    files: {
      get: async (id: string, signal?: AbortSignal) =>
        vb.parse(attachmentSchema, await get(`/files/${id}`, signal)),
      put: async (id: string, asset: Attachment) => {
        await request(`/files/${id}`, asset, "PUT");
      },
    },
    workspaces: {
      list: async (signal?: AbortSignal) =>
        vb.parse(vb.array(workspaceSchema), await get("/workspaces", signal)),
      create: async (workspace: Workspace) => {
        await request("/workspaces", workspace);
      },
      update: async (id: string, body: WorkspaceUpdateBody) => {
        await request(`/workspaces/${id}`, body, "PUT");
      },
      stopSharing: async (id: string, body: WorkspaceStopSharingBody) => {
        await request(`/workspaces/${id}/stop-sharing`, body);
      },
      join: async (body: WorkspaceJoinBody) => {
        await request("/workspaces/join", body);
      },
      members: {
        list: async (workspaceId: string, signal?: AbortSignal) =>
          vb.parse(vb.array(workspaceMemberSchema), await get(`/workspaces/${workspaceId}/members`, signal)),
        update: async (workspaceId: string, memberId: string, body: WorkspaceMemberUpdateBody) => {
          await request(`/workspaces/${workspaceId}/members/${memberId}`, body, "PUT");
        },
      },
      invitations: {
        create: async (workspaceId: string, body: WorkspaceInvitationCreateBody) => {
          await request(`/workspaces/${workspaceId}/invitations`, body);
        },
        preview: async (body: InvitationTokenBody) =>
          vb.parse(
            workspaceInvitationPreviewSchema,
            await request("/workspaces/invitations/preview", body),
          ),
      },
    },
  },
};
