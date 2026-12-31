import { vi, expect, it } from "vite-plus/test";
vi.mock("@veylo/db", async () => {
  const { accounts, items } = await import("./api-mocks");
  return {
    reserveAttachment: vi.fn(async () => crypto.randomUUID()),
    finishAttachment: vi.fn(),
    D1AccountRepository: function () {
      return accounts;
    },
    D1ItemRepository: function () {
      return items;
    },
  };
});
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);
import { finishAttachment } from "@veylo/db";
import { REAUTH_LIFETIME } from "../../../../packages/auth/src/index";
import { encryptedItem, syncEvent } from "../../../../tests/fixtures/encrypted";
import { humanCookie } from "../../../../tests/fixtures/human"; // Mock only external persistence and the authenticator; exercise real routing, schemas and hashing.
import { app } from "../index";
import {
  storedFile,
  registerFixtureHooks,
  rateLimit,
  accounts,
  items,
  bundle,
  userId,
  session,
  env,
  files,
  pages,
  notifyRoom,
  call,
  serverRequest,
  result,
} from "./api.fixture";
registerFixtureHooks();
it("serves scoped navigation and body history through the HTTP recovery endpoint", async () => {
  const responsePage = { events: [], cursor: 0, more: false };
  const pageId = crypto.randomUUID();
  items.pullStream.mockResolvedValue(responsePage);
  expect(await result(await call("/sync?stream=navigation"))).toStrictEqual({
    status: 200,
    body: responsePage,
  });
  expect(items.pullStream).toHaveBeenLastCalledWith(userId, 0, undefined, undefined);
  expect(await result(await call(`/sync?stream=${pageId}`))).toStrictEqual({
    status: 200,
    body: responsePage,
  });
  expect(items.pullStream).toHaveBeenLastCalledWith(userId, 0, undefined, pageId);
});
it("accepts current keys and precise conflicts but rejects retired and unknown write keys", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const mutation = { id: item.revisionId, baseVersion: 0, item };
  const event = syncEvent(item);
  items.push
    .mockResolvedValueOnce({ ok: true, event, navigationPrevious: 0 })
    .mockResolvedValueOnce({ ok: false, item, version: 2 });
  expect(await result(await call("/sync", mutation))).toStrictEqual({ status: 200, body: event });
  expect(items.push).toHaveBeenCalledWith(userId, mutation, userId);
  expect(await result(await call("/sync", mutation))).toStrictEqual({
    status: 409,
    body: { item, version: 2 },
  });
  expect(
    await result(await call("/sync", { ...mutation, item: { ...item, keyVersion: 999 } })),
  ).toStrictEqual({ status: 422, body: { error: "KEY_REFRESH_REQUIRED" } });
  accounts.vault.mockResolvedValueOnce({ ...bundle.vaults[0], keyVersion: 2, userId });
  expect((await call("/sync", mutation)).status).toBe(422);
  expect(items.push).toHaveBeenCalledTimes(2);
  expect(notifyRoom).toHaveBeenCalledTimes(1);
  const request = notifyRoom.mock.calls[0][0];
  expect(await request.json()).toStrictEqual({
    userId,
    sessionId: session.id,
    pageId: "scope",
    itemId: item.id,
    sessionExpiresAt: expect.any(Number) as unknown,
    cursor: event.cursor,
    event,
    previous: 0,
  });
  expect(pages.idFromName).toHaveBeenCalledWith(`personal:${userId}`);
});
it("rejects an offline write encrypted with a retired key before persisting it", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  accounts.account.mockResolvedValue({
    bundle: {
      ...bundle,
      vaults: [{ ...bundle.vaults[0], keyVersion: 2, previous: [bundle.vaults[0]] }],
    },
  });
  accounts.vault.mockResolvedValue({ ...bundle.vaults[0], keyVersion: 2, userId });
  items.push.mockResolvedValue({ ok: true, event: syncEvent(item) });
  expect(
    await result(await call("/sync", { id: item.revisionId, baseVersion: 0, item })),
  ).toStrictEqual({
    status: 422,
    body: { error: "KEY_REFRESH_REQUIRED" },
  });
  expect(items.push).not.toHaveBeenCalled();
});
it("reports a key change racing with persistence as requiring a refresh", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  items.push.mockRejectedValueOnce(new Error("KEY_REFRESH_REQUIRED"));
  expect(
    await result(await call("/sync", { id: item.revisionId, baseVersion: 0, item })),
  ).toStrictEqual({
    status: 422,
    body: { error: "KEY_REFRESH_REQUIRED" },
  });
});
it("reports viewer write rejection and denies uploads before accessing R2", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  items.push.mockRejectedValueOnce(new Error("WORKSPACE_READ_ONLY"));
  expect(
    await result(await call("/sync", { id: item.revisionId, baseVersion: 0, item })),
  ).toStrictEqual({
    status: 403,
    body: { error: "WORKSPACE_READ_ONLY" },
  });
  const asset = {
    id: crypto.randomUUID(),
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.content,
    content: item.content,
  };
  accounts.vault.mockResolvedValue({ kind: "workspace", writable: false });
  expect(await result(await call(`/files/${asset.id}`, asset, "PUT"))).toStrictEqual({
    status: 403,
    body: { error: "WORKSPACE_READ_ONLY" },
  });
  expect(files.put).not.toHaveBeenCalled();
});
it.for([
  ["read-only", 403],
  ["departed", 404],
] as const)(
  "removes an unpublished attachment when permission changes to %s during upload",
  async ([outcome, expectedStatus]) => {
    const item = encryptedItem({ vaultId: bundle.vaults[0].id });
    const asset = {
      id: item.id,
      vaultId: item.vaultId,
      keyVersion: 1,
      wrappedKey: item.wrappedKey,
      content: item.content,
    };
    const vault = { kind: "workspace", userId, keyVersion: 1 };
    accounts.vault
      .mockResolvedValueOnce({ ...vault, writable: true })
      .mockResolvedValueOnce(secondVaultAccess(vault, outcome));
    accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
    const response = await call(`/files/${asset.id}`, asset, "PUT");
    expect(response.status).toBe(expectedStatus);
    expect(files.put).toHaveBeenCalledTimes(1);
    expect(files.delete).toHaveBeenCalledExactlyOnceWith(files.put.mock.calls[0][0]);
  },
);
it("denies an attachment read when the workspace access ends during storage retrieval", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  accounts.readableAttachment
    .mockResolvedValueOnce({ objectKey: "asset" })
    .mockResolvedValueOnce(undefined);
  files.get.mockResolvedValueOnce(storedFile(JSON.stringify(asset)));
  expect(
    await result(await call(`/files/${asset.id}`, undefined, "GET", { "If-None-Match": "*" })),
  ).toStrictEqual({
    status: 404,
    body: { error: "ATTACHMENT_NOT_FOUND" },
  });
});
it.for([undefined, { deleted: true, kind: "notes" }, { deleted: false, kind: "passwords" }])(
  "denies sync into unavailable or retired vault %j",
  async (vault) => {
    accounts.vault.mockResolvedValueOnce(vault);
    const item = encryptedItem();
    expect((await call("/sync", { id: item.revisionId, baseVersion: 0, item })).status).toBe(404);
    expect(items.push).not.toHaveBeenCalled();
  },
);
it("rejects malformed JSON and invalid mutation IDs before accessing vault data", async () => {
  const response = await app.request(
    serverRequest("/sync", {
      method: "POST",
      headers: {
        Origin: env.APP_ORIGIN,
        "X-Veylo-Request": "1",
        "Content-Type": "application/json",
        Cookie: `veylo_session=x; ${await humanCookie(env.TURNSTILE_SECRET_KEY, false)}`,
      },
      body: "{",
    }),
    undefined,
    env,
  );
  expect(await result(response)).toStrictEqual({ status: 400, body: { error: "INVALID_REQUEST" } });
  const item = encryptedItem();
  expect((await call("/sync", { id: crypto.randomUUID(), baseVersion: 0, item })).status).toBe(400);
  expect(accounts.vault).not.toHaveBeenCalled();
});
it("uploads immutable attachments under the account namespace and accepts exact retries", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  expect(await result(await call(`/files/${asset.id}`, asset, "PUT"))).toStrictEqual({
    status: 200,
    body: { id: asset.id },
  });
  expect(files.get).not.toHaveBeenCalled();
  expect(files.put).toHaveBeenCalledWith(
    expect.stringMatching(new RegExp(`^${userId}/${asset.id}/[0-9a-f-]{36}$`)) as unknown,
    new TextEncoder().encode(JSON.stringify(asset)),
    {
      httpMetadata: { contentType: "application/octet-stream" },
      onlyIf: { etagDoesNotMatch: "*" },
    },
  );
  accounts.attachment.mockResolvedValue({
    vaultId: asset.vaultId,
    objectKey: files.put.mock.calls[0][0],
  });
  files.get.mockResolvedValueOnce(storedFile(JSON.stringify(asset)));
  expect((await call(`/files/${asset.id}`, asset, "PUT")).status).toBe(200);
  expect(files.put).toHaveBeenCalledTimes(1);
  expect(accounts.addAttachment).toHaveBeenCalledWith(
    expect.objectContaining({
      id: asset.id,
      userId,
      vaultId: asset.vaultId,
      objectKey: expect.stringMatching(
        new RegExp(`^${userId}/${asset.id}/[0-9a-f-]{36}$`),
      ) as unknown,
    }) as unknown,
    1,
    userId,
    JSON.stringify(asset).length,
  );
  files.get.mockResolvedValueOnce(storedFile("different encrypted content"));
  expect(await result(await call(`/files/${asset.id}`, asset, "PUT"))).toStrictEqual({
    status: 409,
    body: { error: "IMMUTABLE_FILE" },
  });
  files.put.mockResolvedValueOnce(null);
  expect((await call(`/files/${asset.id}`, asset, "PUT")).status).toBe(409);
});
it.for([
  { failure: "put", status: 500, attempts: 1 },
  { failure: "conflict", status: 409, attempts: 1 },
  { failure: "lookup", status: 500, attempts: 1 },
  { failure: "delete", status: 500, attempts: 1 },
  { failure: "repair", status: 500, attempts: 2 },
  { failure: "repairLookup", status: 500, attempts: 2 },
] as const)("finishes reservations on $failure failure", async ({ failure, status, attempts }) => {
  env.ACCOUNT_ERASURE = "review";
  env.ERASURE_LEDGER = { ...files, get: async () => null };
  const asset = encryptedItem({ vaultId: bundle.vaults[0].id });
  const error = new Error("offline");
  const inject = {
    put: () => files.put.mockRejectedValueOnce(error),
    conflict: () => files.put.mockResolvedValueOnce(null),
    lookup: () => accounts.attachment.mockResolvedValueOnce(undefined).mockRejectedValueOnce(error),
    delete: () => files.delete.mockRejectedValueOnce(error),
    repairLookup: () => {
      const registered = { ...asset, objectKey: userId + "/" + asset.id };
      accounts.attachment
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(registered)
        .mockResolvedValueOnce(registered)
        .mockRejectedValueOnce(error);
      accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
    },
    repair: () => {
      accounts.attachment
        .mockResolvedValueOnce(undefined)
        .mockResolvedValue({ ...asset, objectKey: userId + "/" + asset.id });
      accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
      files.put.mockResolvedValueOnce({ etag: "stored" }).mockRejectedValueOnce(error);
    },
  };
  inject[failure]();
  expect((await call("/files/" + asset.id, asset, "PUT")).status).toBe(status);
  expect(finishAttachment).toHaveBeenCalledTimes(attempts);
});
it("requires a recently authenticated workspace owner and valid wrapping key to stop sharing", async () => {
  const id = crypto.randomUUID();
  const access = {
    vaultId: bundle.vaults[0].id,
    keyVersion: 1,
    wrappedKey: bundle.vaults[0].master,
  };
  const body = { access, metadata: bundle.vaults[0].master, baseVersion: 1 };
  accounts.vault.mockResolvedValue({ id, userId, kind: "workspace", keyVersion: 1 });
  accounts.stopSharing.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await call(`/workspaces/${id}/stop-sharing`, body)).status).toBe(200);
  expect(accounts.stopSharing).toHaveBeenCalledWith(
    userId,
    { id, ownerId: userId, access, metadata: body.metadata },
    1,
  );
  expect((await call(`/workspaces/${id}/stop-sharing`, body)).status).toBe(409);
  expect(
    (
      await call(`/workspaces/${id}/stop-sharing`, {
        ...body,
        access: { ...access, vaultId: crypto.randomUUID() },
      })
    ).status,
  ).toBe(400);
  for (const vault of [
    undefined,
    { userId: crypto.randomUUID(), kind: "workspace" },
    { userId, kind: "notes" },
    { userId, kind: "workspace", deleted: true },
  ]) {
    accounts.vault.mockResolvedValueOnce(vault);
    expect((await call(`/workspaces/${id}/stop-sharing`, body)).status).toBe(403);
  }
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() - REAUTH_LIFETIME - 1 },
    device: { status: "approved" },
  });
  expect((await call(`/workspaces/${id}/stop-sharing`, body)).status).toBe(403);
  expect(accounts.stopSharing).toHaveBeenCalledTimes(2);
});
it("routes the scoped socket after origin and session checks", async () => {
  const headers = { Upgrade: "websocket", Origin: env.APP_ORIGIN };
  const response = await call("/sync/socket", undefined, "GET", headers);
  expect(response.status).toBe(204);
  expect(pages.idFromName).toHaveBeenCalledExactlyOnceWith(`personal:${userId}`);
  expect(notifyRoom.mock.calls[0][0].headers.get("X-Veylo-Session")).toBe(session.id);
});
it.for([
  [403, 0],
  [503, 1],
] as const)(
  "acknowledges a durable save when the room returns %s",
  async ([status, expectedLogs]) => {
    const item = encryptedItem({ vaultId: bundle.vaults[0].id });
    const event = syncEvent(item);
    items.push.mockResolvedValueOnce({ ok: true, event });
    notifyRoom.mockResolvedValueOnce(new Response(null, { status }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await result(await call("/sync", { id: item.revisionId, baseVersion: 0, item })),
    ).toStrictEqual({
      status: 200,
      body: event,
    });
    expect(log).toHaveBeenCalledTimes(expectedLogs);
  },
);
it("avoids over-budget uploads and cleans up only the losing object on a registration race", async () => {
  const { id, vaultId, wrappedKey, content } = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = { id, vaultId, keyVersion: 1, wrappedKey, content };
  const upload = async () => result(await call(`/files/${id}`, asset, "PUT"));
  const rejection = { status: 429, body: { error: "WRITE_BUDGET_EXCEEDED" } };
  accounts.checkAttachmentBudget.mockRejectedValueOnce(new Error(rejection.body.error));
  expect(await upload()).toStrictEqual(rejection);
  expect(files.put).not.toHaveBeenCalled();
  accounts.addAttachment.mockRejectedValueOnce(new Error(rejection.body.error));
  expect(await upload()).toStrictEqual(rejection);
  expect(files.delete).toHaveBeenCalledExactlyOnceWith(files.put.mock.calls[0][0]);
});
it("limits authenticated writes independently of reads before accessing vault data", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  rateLimit.mockImplementation(async ({ key }) => ({ success: key !== `sync:POST:${userId}` }));
  expect((await call("/sync", { id: item.revisionId, baseVersion: 0, item })).status).toBe(429);
  expect(accounts.vault).not.toHaveBeenCalled();
  items.pull.mockResolvedValueOnce({ events: [], cursor: 0, more: false });
  expect((await call("/sync?cursor=0")).status).toBe(200);
});
it("allows restoration of an already registered missing object without new storage allowance", async () => {
  const { id, vaultId, wrappedKey, content } = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = { id, vaultId, keyVersion: 1, wrappedKey, content };
  const objectKey = userId + "/" + id;
  accounts.attachment.mockResolvedValue({ id, vaultId, objectKey });
  accounts.checkAttachmentBudget.mockRejectedValue(new Error("WRITE_BUDGET_EXCEEDED"));
  accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
  files.get.mockResolvedValueOnce(null).mockResolvedValueOnce(storedFile(JSON.stringify(asset)));
  expect((await call(`/files/${id}`, asset, "PUT")).status).toBe(200);
  expect(files.put.mock.calls[0][0]).toBe(objectKey);
  expect(files.delete).not.toHaveBeenCalled();
});
it("tracks both PUT attempts when a concurrent registration needs repair", async () => {
  env.ACCOUNT_ERASURE = "review";
  env.ERASURE_LEDGER = { ...files, get: async () => null };
  const { id, vaultId, wrappedKey, content } = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = { id, vaultId, keyVersion: 1, wrappedKey, content };
  const objectKey = userId + "/" + id;
  accounts.attachment
    .mockResolvedValue({ id, vaultId, objectKey })
    .mockResolvedValueOnce(undefined);
  accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
  expect((await call("/files/" + id, asset, "PUT")).status).toBe(200);
  expect(files.put).toHaveBeenCalledTimes(2);
  expect(finishAttachment).toHaveBeenCalledTimes(2);
  expect(files.delete).not.toHaveBeenCalledWith(objectKey);
});

function secondVaultAccess<T extends object>(vault: T, outcome: "read-only" | "departed") {
  return outcome === "read-only" ? { ...vault, writable: false } : undefined;
}

it("cleans up a repair PUT when the registration was retired during upload", async () => {
  const { id, vaultId, wrappedKey, content } = encryptedItem({ vaultId: bundle.vaults[0].id });
  const objectKey = `${userId}/${id}/${crypto.randomUUID()}`;
  const registered = { id, vaultId, objectKey };
  accounts.attachment
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(registered)
    .mockResolvedValueOnce(registered)
    .mockResolvedValue(undefined);
  accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
  expect(
    (await call("/files/" + id, { id, vaultId, keyVersion: 1, wrappedKey, content }, "PUT")).status,
  ).toBe(409);
  expect(files.delete).toHaveBeenCalledWith(objectKey);
});
