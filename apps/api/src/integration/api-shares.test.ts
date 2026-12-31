import { expect, it, vi } from "vite-plus/test";
import { accounts, call, registerFixtureHooks, result } from "./api.fixture";

vi.mock("@veylo/db", async () => ({
  D1AccountRepository: function () {
    return accounts;
  },
}));
registerFixtureHooks();

const envelope = { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "A".repeat(24) };
const request = (path: string) => call(path, undefined, "GET", { Cookie: "" }, false);
it("serves an encrypted snapshot anonymously and hides expired snapshots", async () => {
  const id = crypto.randomUUID();
  accounts.share.mockResolvedValueOnce({ id, envelope, expiresAt: null });
  const response = await request(`/shares/${id}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toStrictEqual({ envelope });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  accounts.share.mockResolvedValueOnce({ id, envelope, expiresAt: Date.now() - 1 });
  expect((await request(`/shares/${id}`)).status).toBe(404);
  accounts.share.mockResolvedValueOnce({ id, envelope: null, expiresAt: null });
  expect((await request(`/shares/${id}`)).status).toBe(404);
});

it("requires an authenticated session for create, list, and revoke", async () => {
  const id = crypto.randomUUID();
  const anon = { Cookie: "" };
  expect((await call("/shares", {}, "POST", anon)).status).toBe(401);
  expect((await call("/shares", undefined, "GET", anon)).status).toBe(401);
  expect((await call(`/shares/${id}`, {}, "DELETE", anon)).status).toBe(401);
});

it("creates and revokes a snapshot through the owner-only repository contract", async () => {
  const id = crypto.randomUUID();
  accounts.createShare.mockResolvedValueOnce(true);
  expect(
    await result(
      await call("/shares", {
        id,
        vaultId: crypto.randomUUID(),
        pageId: crypto.randomUUID(),
        envelope,
        expiresAt: null,
      }),
    ),
  ).toStrictEqual({ status: 200, body: { id } });
  accounts.deleteShare.mockResolvedValueOnce(true);
  expect(await result(await call(`/shares/${id}`, undefined, "DELETE"))).toStrictEqual({
    status: 200,
    body: { ok: true },
  });
});

it("rejects expired publications and hides unavailable links from management", async () => {
  const id = crypto.randomUUID();
  const vaultId = crypto.randomUUID();
  const pageId = crypto.randomUUID();
  const input = { id, vaultId, pageId, envelope, expiresAt: Date.now() - 1 };
  expect((await call("/shares", input)).status).toBe(422);
  expect(accounts.createShare).not.toHaveBeenCalled();
  accounts.createShare.mockResolvedValueOnce(false);
  expect((await call("/shares", { ...input, expiresAt: Date.now() + 60000 })).status).toBe(403);
  accounts.listShares.mockResolvedValueOnce([]);
  expect(await result(await call(`/shares?vaultId=${vaultId}&pageId=${pageId}`))).toStrictEqual({
    status: 200,
    body: { shares: [] },
  });
  accounts.listShares.mockResolvedValueOnce([{ id, pageId, createdAt: 1, expiresAt: null }]);
  expect(await result(await call(`/shares?vaultId=${vaultId}`))).toStrictEqual({
    status: 200,
    body: { shares: [{ id, pageId, createdAt: 1, expiresAt: null }] },
  });
  expect((await call(`/shares?vaultId=${vaultId}&pageId=`)).ok).toBe(false);
  accounts.deleteShare.mockResolvedValueOnce(false);
  expect((await call(`/shares/${id}`, {}, "DELETE")).status).toBe(404);
});
