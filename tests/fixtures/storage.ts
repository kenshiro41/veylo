import { expect } from "vite-plus/test";
import { type LocalStore } from "../../packages/storage/src/index";

export async function closeOwnedTestStore(db: LocalStore) {
  // Standalone reads can resolve before the underlying IndexedDB transaction completes.
  // A transaction spanning every table waits for earlier transactions on this store.
  try {
    if (db.isOpen()) await db.transaction("rw", db.tables, () => db.meta.count());
  } finally {
    db.close();
  }
}

export async function deleteOwnedTestStore(db: LocalStore) {
  try {
    await closeOwnedTestStore(db);
  } finally {
    let blocked = false;
    db.on("blocked", () => {
      blocked = true;
    });
    await db.delete();
    expect(blocked, `Database deletion was blocked: ${db.name}`).toBe(false);
  }
}

export async function deleteOwnedTestStores(stores: LocalStore[]) {
  const results = await Promise.allSettled(stores.map(deleteOwnedTestStore));
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length) {
    throw new AggregateError(
      failures.map(({ reason }): unknown => reason),
      "Test database cleanup failed",
    );
  }
}
