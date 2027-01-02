import * as v from "valibot";
import { type Envelope, envelopeSchema, idSchema } from "@veylo/shared";
import { get, request } from "./transport";

export const shares = {
  list: async (vaultId: string, pageId?: string) => {
    const query = new URLSearchParams({ vaultId });
    if (pageId !== undefined) query.set("pageId", pageId);
    const result = v.parse(
      v.object({
        shares: v.array(
          v.object({
            id: idSchema,
            pageId: idSchema,
            createdAt: v.number(),
            expiresAt: v.nullable(v.number()),
          }),
        ),
      }),
      await get(`/shares?${query}`),
    );
    return result.shares;
  },
  create: async (body: {
    id: string;
    vaultId: string;
    pageId: string;
    envelope: Envelope;
    expiresAt: number | null;
  }) => {
    const { id, vaultId, pageId, envelope, expiresAt } = body;
    await request("/shares", { id, vaultId, pageId, envelope, expiresAt });
  },
  revoke: async (id: string) => {
    await request(`/shares/${id}`, {}, "DELETE");
  },
  read: async (id: string) => {
    const response = await fetch(`/api/shares/${v.parse(idSchema, id)}`, {
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(
        response.status === 404
          ? "共有ページが見つからないか、共有が終了しています"
          : "共有ページを取得できませんでした。しばらく待ってから再試行してください",
      );
    }
    return v.parse(v.object({ envelope: envelopeSchema }), await response.json()).envelope;
  },
};
