import { assert, expect, it } from "vite-plus/test";
import { tokenHash } from "@veylo/auth";
import {
  registerFixtureHooks as registerD1,
  register,
  accounts,
  items,
  mutation,
} from "../../../../packages/db/src/db.fixture";
import { d1 } from "../../../../tests/fixtures/d1";
import { drainTrashAttachments } from "../sync/trash-gc";
import { registerFixtureHooks, call, env, files, result } from "./api.fixture";

registerD1();
registerFixtureHooks();
it("retires only the owner's registration and retries failed R2 cleanup without reusing the ID", async () => {
  env.DB = d1;
  const user = await register();
  const userId = user.bundle.id;
  const vaultId = user.bundle.vaults[0].id;
  await d1
    .prepare("update sessions set id=? where id=?")
    .bind(await tokenHash("session-token"), user.sessionHash)
    .run();
  const trash = mutation(vaultId);
  trash.item.deleted = true;
  await items.push(userId, trash);
  const purge = mutation(vaultId, trash.item.id, 1);
  purge.item.deleted = true;
  purge.item.navigation = { ...purge.item.content, purged: true };
  const saved = await items.push(userId, purge);
  assert(saved.ok);
  const id = crypto.randomUUID();
  const objectKey = `${userId}/${id}/${crypto.randomUUID()}`;
  await accounts.addAttachment({ userId, vaultId, id, objectKey, createdAt: Date.now() });
  const secondId = crypto.randomUUID();
  const secondKey = `${userId}/${secondId}/${crypto.randomUUID()}`;
  await accounts.addAttachment({
    userId,
    vaultId,
    id: secondId,
    objectKey: secondKey,
    createdAt: Date.now(),
  });
  const body = { vaultId, ids: [id, secondId], cursor: saved.event.cursor };
  expect((await call("/trash/gc", { ...body, ids: [id, id] })).status).toBe(400);
  files.delete.mockRejectedValueOnce(new Error("unavailable"));
  const response = await result(await call("/trash/gc", body));
  expect(response.status).toBe(200);
  expect(response.body).toHaveProperty("removed", expect.arrayContaining(body.ids));
  const failedKey = files.delete.mock.calls[0][0];
  expect(await accounts.attachment(id)).toBeUndefined();
  expect(files.delete).toHaveBeenCalledWith(objectKey);
  expect(files.delete).toHaveBeenCalledWith(secondKey);
  files.delete.mockReset();
  await drainTrashAttachments(env);
  await drainTrashAttachments(env);
  expect(files.delete).toHaveBeenCalledTimes(1);
  expect(files.delete).toHaveBeenCalledWith(failedKey);
});

it("keeps a replacement receipt pending when the old deletion finishes", async () => {
  env.DB = d1;
  const { bundle } = await register();
  const id = crypto.randomUUID();
  const key = `${bundle.id}/${id}/original`;
  const replacement = `${bundle.id}/${id}/replacement`;
  await d1
    .prepare(
      "insert into attachment_retirements (id,user_id,vault_id,object_key,created_at) values (?,?,?,?,0)",
    )
    .bind(id, bundle.id, bundle.vaults[0].id, key)
    .run();
  files.delete.mockImplementationOnce(async () => {
    await d1
      .prepare("update attachment_retirements set object_key=? where id=?")
      .bind(replacement, id)
      .run();
  });
  await drainTrashAttachments(env);
  await drainTrashAttachments(env);
  expect(files.delete.mock.calls).toStrictEqual([[key], [replacement]]);
});
