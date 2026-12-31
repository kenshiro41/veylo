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
  const body = { vaultId, ids: [id], cursor: saved.event.cursor };
  expect((await call("/trash/gc", { ...body, ids: [id, id] })).status).toBe(400);
  files.delete.mockRejectedValueOnce(new Error("unavailable"));
  expect(await result(await call("/trash/gc", body))).toStrictEqual({
    status: 200,
    body: { removed: [id] },
  });
  expect(await accounts.attachment(id)).toBeUndefined();
  expect(files.delete).toHaveBeenCalledWith(objectKey);
  await drainTrashAttachments(env);
  await drainTrashAttachments(env);
  expect(files.delete).toHaveBeenCalledTimes(2);
});
