import * as v from "valibot";
import { attachmentSchema } from "@veylo/shared";
import type {
  AccountAvatarDeleteBody,
  AccountAvatarUpdateBody,
  WorkspaceProfileUpdateBody,
} from "@veylo/shared/requests";

type ApiTransport = {
  get: (path: string, signal?: AbortSignal) => Promise<unknown>;
  request: (path: string, body: unknown, method?: string, signal?: AbortSignal) => Promise<unknown>;
};

const profileUpdateResponseSchema = v.object({
  ok: v.literal(true),
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  updatedAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export function createAccountAvatarApi({ get, request }: ApiTransport) {
  return {
    update: async (body: AccountAvatarUpdateBody) => {
      await request("/account/avatar", body, "PUT");
    },
    remove: async (body: AccountAvatarDeleteBody) => {
      await request("/account/avatar", body, "DELETE");
    },
    get: async (id: string, signal?: AbortSignal) =>
      v.parse(attachmentSchema, await get(`/account/avatar/${encodeURIComponent(id)}`, signal)),
  };
}

export function createWorkspaceProfileApi({ get, request }: ApiTransport) {
  return {
    update: async (workspaceId: string, body: WorkspaceProfileUpdateBody) =>
      v.parse(
        profileUpdateResponseSchema,
        await request(`/workspaces/${encodeURIComponent(workspaceId)}/profile`, body, "PUT"),
      ),
    avatar: async (workspaceId: string, userId: string, avatarId: string, signal?: AbortSignal) =>
      v.parse(
        attachmentSchema,
        await get(
          `/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}/avatar/${encodeURIComponent(avatarId)}`,
          signal,
        ),
      ),
  };
}
