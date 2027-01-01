import * as v from "valibot";
import { get, request } from "./transport";
export const push = {
  get: async (signal?: AbortSignal) =>
    v.parse(
      v.object({ publicKey: v.nullable(v.string()), endpoint: v.nullable(v.string()) }),
      await get("/push", signal),
    ),
  subscribe: async (
    body: { endpoint: string; p256dh: string; auth: string },
    signal?: AbortSignal,
  ) => {
    await request("/push", body, "PUT", signal);
  },
  unsubscribe: async (signal?: AbortSignal) => {
    await request("/push", {}, "DELETE", signal);
  },
  mention: async (workspaceId: string, pageId: string, userId: string) => {
    await request("/push/mention", { workspaceId, pageId, userId });
  },
};
