import { expect } from "vite-plus/test";
import { type LocalStore } from "../../packages/storage/src/index";

export async function deleteOwnedTestStore(db: LocalStore) {
  // Standalone reads can resolve before the underlying IndexedDB transaction completes.
  // A transaction spanning every table waits for earlier transactions on this store.
  if (db.isOpen()) await db.transaction("rw", db.tables, () => db.meta.count());
  db.close();
  let blocked = false;
  db.on("blocked", () => {
    blocked = true;
  });
  await db.delete();
  expect(blocked, `Database deletion was blocked: ${db.name}`).toBe(false);
}
