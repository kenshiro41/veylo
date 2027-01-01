import * as v from "valibot";
import { attachmentSchema, idSchema, type Attachment } from "@veylo/shared";
import { get, request } from "./transport";
export const files = {
  collect: async (body: { vaultId: string; cursor: number; ids: string[] }) =>
    v.parse(v.object({ removed: v.array(v.string()) }), await request("/trash/gc", body)),
  get: async (id: string, signal?: AbortSignal) =>
    v.parse(attachmentSchema, await get(`/files/${id}`, signal)),
  put: async (id: string, asset: Attachment) => {
    await request(`/files/${id}`, asset, "PUT");
  },

  migrationPage: async (vaultId: string, keyVersion: number, after?: string) => {
    const query = new URLSearchParams({ vaultId, keyVersion: String(keyVersion) });
    if (after) query.set("after", after);
    return v.parse(
      v.pipe(v.array(idSchema), v.maxLength(64)),
      await request(`/files?${query}`, {}),
    );
  },
  replace: async (asset: Attachment, iv: string) =>
    v.parse(v.literal(asset.id), await request(`/files/${asset.id}`, { asset, iv })),
};
