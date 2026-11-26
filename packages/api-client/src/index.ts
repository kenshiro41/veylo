import {
  type Attachment,
  type DeviceKeyGrant,
  type DeviceProof,
  type Envelope,
  type KeyBundle,
  type Mutation,
  type PasskeyResponse,
  type Workspace,
  type WorkspaceAccess,
  type WorkspaceRole,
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
import { ApiError, get, request, setTurnstileHandler } from "./transport";

export { ApiError, setTurnstileHandler };

export const api = {
  v1: {
    me: async (signal?: AbortSignal) => sessionSchema.parse(await get("/me", signal)),
    logout: async () => {
      await request("/logout", {});
    },
    turnstile: {
      status: async (signal?: AbortSignal) => {
        await get("/turnstile/status", signal);
      },
      verify: async (body: { token: string }) => {
        await request("/turnstile/verify", body);
      },
    },
    auth: {
      login: {
        options: async (body: { expectedUserId?: string; knownDeviceId?: string | null }) =>
          loginOptionsResponseSchema.parse(await request("/auth/login/options", body)),
        verify: async (body: { response: PasskeyResponse; deviceProof: DeviceProof }) =>
          sessionSchema.parse(await request("/auth/login/verify", body)),
      },
      register: {
        options: async (body: { bundleId: string }) =>
          registerOptionsResponseSchema.parse(await request("/auth/register/options", body)),
        verify: async (body: {
          response: PasskeyResponse;
          bundle: KeyBundle;
          deviceProof: DeviceProof;
          recoveryPublicKey: string;
          passkeyName?: string;
          deviceGrant: DeviceKeyGrant;
        }) => sessionSchema.parse(await request("/auth/register/verify", body)),
      },
      reauth: {
        options: async () =>
          reauthOptionsResponseSchema.parse(await request("/auth/reauth/options", {})),
        verify: async (body: { response: PasskeyResponse; deviceProof: DeviceProof }) => {
          await request("/auth/reauth/verify", body);
        },
      },
      passkeys: {
        list: async (signal?: AbortSignal) =>
          accountPasskeysSchema.parse(await get("/auth/passkeys", signal)),
        options: async () =>
          registrationOptionsSchema.parse(await request("/auth/passkeys/options", {})),
        verify: async (
          body: PasskeyResponse | { response: PasskeyResponse; passkeyName?: string },
        ) => {
          await request("/auth/passkeys/verify", body);
        },
        verifyUnlock: async (body: {
          response: PasskeyResponse;
          bundle: KeyBundle;
          baseVersion: number;
          passkeyName?: string;
        }) => keyVersionSchema.parse(await request("/auth/passkeys/verify", body)),
        revoke: async (id: string) =>
          passkeyRevokeResponseSchema.parse(
            await request(`/auth/passkeys/${encodeURIComponent(id)}/revoke`, {}),
          ),
      },
    },
    account: {
      recoveryKey: {
        options: async () =>
          deviceChallengeSchema.parse(await request("/account/recovery-key/options", {})),
        verify: async (body: {
          recoveryPublicKey: string;
          deviceProof: DeviceProof;
          recoverySignature: string;
        }) => {
          await request("/account/recovery-key/verify", body);
        },
      },
    },
    keys: {
      get: async (signal?: AbortSignal) => keyResponseSchema.parse(await get("/keys", signal)),
      update: async (body: {
        bundle: KeyBundle;
        baseVersion: number;
        recoveryPublicKey?: string;
        nextAccessKeyVersion?: number;
        grants?: DeviceKeyGrant[];
      }) => keyVersionSchema.parse(await request("/keys", body)),
    },
    devices: {
      list: async (signal?: AbortSignal) =>
        deviceSchema.array().parse(await get("/devices", signal)),
      approve: async (
        id: string,
        body: {
          targetKeyFingerprint: string;
          expectedAccessKeyVersion?: number;
          renewApproval?: boolean;
          grant: DeviceKeyGrant;
        },
      ) => {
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
          deviceChallengeSchema.parse(await request("/devices/grant/options", {})),
        claim: async (body: { deviceProof: DeviceProof }) =>
          deviceGrantClaimResponseSchema.parse(await request("/devices/grant/claim", body)),
        storeSelf: async (body: { grant: DeviceKeyGrant }) => {
          await request("/devices/grant/self", body);
        },
      },
      recover: {
        options: async () =>
          deviceChallengeSchema.parse(await request("/devices/recover/options", {})),
        verify: async (body: {
          deviceProof: DeviceProof;
          recoverySignature: string;
          revokeOtherDevices?: boolean;
          grant?: DeviceKeyGrant;
        }) => deviceRecoverResponseSchema.parse(await request("/devices/recover/verify", body)),
      },
    },
    sessions: {
      list: async (signal?: AbortSignal) => sessionListSchema.parse(await get("/sessions", signal)),
      revoke: async () => {
        await request("/sessions/revoke", {});
      },
    },
    sync: {
      pull: async (cursor: number, workspaceId?: string) => {
        const path = workspaceId
          ? `/sync?workspace=${workspaceId}&cursor=${cursor}`
          : `/sync?cursor=${cursor}`;
        return pullSchema.parse(await request(path));
      },
      stream: async ({
        cursor,
        stream,
        workspaceId,
      }: {
        cursor: number;
        stream: string;
        workspaceId?: string;
      }) => {
        const query = new URLSearchParams({ cursor: String(cursor), stream });
        if (workspaceId) query.set("workspace", workspaceId);
        return streamPageSchema.parse(await request(`/sync?${query}`));
      },
      push: async (mutation: Mutation) => eventSchema.parse(await request("/sync", mutation)),
    },
    files: {
      get: async (id: string, signal?: AbortSignal) =>
        attachmentSchema.parse(await get(`/files/${id}`, signal)),
      put: async (id: string, asset: Attachment) => {
        await request(`/files/${id}`, asset, "PUT");
      },
    },
    workspaces: {
      list: async (signal?: AbortSignal) =>
        workspaceSchema.array().parse(await get("/workspaces", signal)),
      create: async (workspace: Workspace) => {
        await request("/workspaces", workspace);
      },
      update: async (id: string, body: { metadata: Envelope | null }) => {
        await request(`/workspaces/${id}`, body, "PUT");
      },
      stopSharing: async (
        id: string,
        body: { access: WorkspaceAccess; metadata: Envelope; baseVersion: number },
      ) => {
        await request(`/workspaces/${id}/stop-sharing`, body);
      },
      join: async (body: { id: string; token: string; access: WorkspaceAccess }) => {
        await request("/workspaces/join", body);
      },
      members: {
        list: async (workspaceId: string, signal?: AbortSignal) =>
          workspaceMemberSchema
            .array()
            .parse(await get(`/workspaces/${workspaceId}/members`, signal)),
        update: async (workspaceId: string, memberId: string, body: { role: WorkspaceRole }) => {
          await request(`/workspaces/${workspaceId}/members/${memberId}`, body, "PUT");
        },
      },
      invitations: {
        create: async (
          workspaceId: string,
          body: {
            id: string;
            token: string;
            encryptedKey: Envelope;
            keyVersion: number;
            role: WorkspaceRole;
          },
        ) => {
          await request(`/workspaces/${workspaceId}/invitations`, body);
        },
        preview: async (body: { id: string; token: string }) =>
          workspaceInvitationPreviewSchema.parse(
            await request("/workspaces/invitations/preview", body),
          ),
      },
    },
  },
};
