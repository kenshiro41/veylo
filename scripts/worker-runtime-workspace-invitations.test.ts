import { expect, test } from "bun:test";
import * as v from "valibot";
import { tokenHash } from "../packages/auth/src/index";
import { sealKeyHistorySegment } from "../packages/crypto/src/key-history";
import { D1AccountRepository } from "../packages/db/src/index";
import { keyBundleSchema } from "../packages/shared/src/index";
import legacy from "../tests/fixtures/legacy-backup.json";
import { db, registerFixtureHooks, request } from "./worker-runtime.fixture";

registerFixtureHooks();

test("lists outstanding invitations and cancels them only in an owned workspace", async () => {
  const owner = legacy.bundle;
  const member = v.parse(keyBundleSchema, {
    ...owner,
    id: crypto.randomUUID(),
    vaults: owner.vaults.map((vault) => ({ ...vault, id: crypto.randomUUID() })),
  });
  const token = "workspace-invitation-member";
  const sessionHash = await tokenHash(token);
  const accounts = new D1AccountRepository(db);
  expect(
    await accounts.register({
      bundle: member,
      deviceId: crypto.randomUUID(),
      deviceHash: crypto.randomUUID(),
      name: "invitation test",
      sessionHash,
      expiresAt: Date.now() + 60_000,
      credential: { id: crypto.randomUUID(), publicKey: "AAAA", counter: 0, transports: [] },
    }),
  ).toBe(true);
  const memberHeaders = { Cookie: `__Host-veylo_session=${token}` };
  const workspaceId = crypto.randomUUID();
  const otherWorkspaceId = crypto.randomUUID();
  const envelope = owner.vaults[0].master;
  const access = { vaultId: owner.vaults[0].id, keyVersion: 1, wrappedKey: envelope };
  const memberAccess = { ...access, vaultId: member.vaults[0].id };
  const post = (path: string, body: unknown, headers?: Record<string, string>) =>
    request(path, { method: "POST", body: JSON.stringify(body), headers });
  const create = (
    id: string,
    ownerId: string,
    workspaceAccess: typeof access,
    headers?: Record<string, string>,
  ) => post("/workspaces", { id, ownerId, metadata: envelope, access: workspaceAccess }, headers);
  expect((await create(workspaceId, owner.id, access)).status).toBe(201);
  expect((await create(otherWorkspaceId, member.id, memberAccess, memberHeaders)).status).toBe(201);

  const path = `/workspaces/${workspaceId}/invitations`;
  const offer = {
    id: crypto.randomUUID(),
    token: "A".repeat(43),
    encryptedKey: envelope,
    keyVersion: 1,
    role: "viewer",
  };
  const join = (id: string) => {
    const membershipId = crypto.randomUUID();
    return post(
      "/workspaces/join",
      { ...offer, id, membershipId, access: { ...memberAccess, membershipId } },
      memberHeaders,
    );
  };
  expect((await post(path, offer)).status).toBe(201);

  const expiredId = crypto.randomUUID();
  expect((await post(path, { ...offer, id: expiredId })).status).toBe(201);
  await db
    .prepare("update workspace_invitations set expires_at = 1 where id = ?")
    .bind(expiredId)
    .run();

  const cancel = (workspacePath: string, id: string, headers?: Record<string, string>) =>
    request(`${workspacePath}/${id}`, { method: "DELETE", body: "{}", headers });
  expect((await request(path, { headers: memberHeaders })).status).toBe(403);
  expect((await cancel(path, offer.id, memberHeaders)).status).toBe(403);
  expect(
    (await cancel(`/workspaces/${otherWorkspaceId}/invitations`, offer.id, memberHeaders)).status,
  ).toBe(200);
  const listed = await request(path);
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual([
    { id: offer.id, role: offer.role, expiresAt: expect.any(Number) },
  ]);
  const preview = () => post("/workspaces/invitations/preview", offer, memberHeaders);
  expect((await preview()).status).toBe(200);
  expect((await cancel(path, offer.id)).status).toBe(200);
  expect((await cancel(path, offer.id)).status).toBe(200);
  expect(await (await request(path)).json()).toEqual([]);
  expect((await preview()).status).toBe(404);
  expect((await join(offer.id)).status).toBe(409);

  const usedId = crypto.randomUUID();
  expect((await post(path, { ...offer, id: usedId })).status).toBe(201);
  expect((await join(usedId)).status).toBe(200);
  expect(await (await request(path)).json()).toEqual([]);
  const next = { ...offer, id: crypto.randomUUID() };
  expect((await post(path, next)).status).toBe(201);
  expect((await request(path, { headers: memberHeaders })).status).toBe(403);
  expect((await cancel(path, next.id, memberHeaders)).status).toBe(403);
  expect((await post("/workspaces/invitations/preview", next, memberHeaders)).status).toBe(200);

  const historyWorkspaceId = crypto.randomUUID();
  expect((await create(historyWorkspaceId, owner.id, access)).status).toBe(201);
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const scope = { kind: "workspace", vaultId: historyWorkspaceId } as const;
  const first = await sealKeyHistorySegment(
    key,
    { ...scope, keyVersion: 2, previous: null },
    new Map([[1, new Uint8Array(32)]]),
  );
  const second = await sealKeyHistorySegment(
    key,
    { ...scope, keyVersion: 3, previous: first.head },
    new Map([[2, new Uint8Array(32)]]),
  );
  for (const [baseVersion, history] of [[1, first], [2, second]] as const) {
    expect(
      (
        await post(`/workspaces/${historyWorkspaceId}/stop-sharing`, {
          baseVersion,
          history,
          access,
          metadata: envelope,
        })
      ).status,
    ).toBe(200);
  }
  const historyPath = `/workspaces/${historyWorkspaceId}/invitations`;
  const historyOffer = {
    ...offer,
    id: crypto.randomUUID(),
    keyVersion: 3,
    historyDigest: second.head.digest,
  };
  expect((await post(historyPath, historyOffer)).status).toBe(201);
  const historyRequest = { ...historyOffer, atOrBelow: 2 };
  const fetchHistory = () =>
    post("/workspaces/invitations/history", historyRequest, memberHeaders);
  expect(await (await fetchHistory()).json()).toEqual([first]);
  expect((await cancel(historyPath, historyOffer.id)).status).toBe(200);
  expect((await fetchHistory()).status).toBe(404);

  const raceOffer = { ...historyOffer, id: crypto.randomUUID() };
  expect((await post(historyPath, raceOffer)).status).toBe(201);
  const [cancelled, joined] = await Promise.all([
    cancel(historyPath, raceOffer.id),
    post("/workspaces/join", { ...raceOffer, access: memberAccess }, memberHeaders),
  ]);
  expect(cancelled.status).toBe(200);
  expect([200, 409]).toContain(joined.status);
  const members = await request(`/workspaces/${historyWorkspaceId}/members`);
  expect(members.status).toBe(200);
  expect(await members.json()).toHaveLength(joined.status === 200 ? 1 : 0);
  expect(await (await request(historyPath)).json()).toEqual([]);
  expect(
    (await post("/workspaces/invitations/history", { ...raceOffer, atOrBelow: 2 }, memberHeaders))
      .status,
  ).toBe(404);
});
