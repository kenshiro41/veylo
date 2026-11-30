import { expect, it, vi } from "vite-plus/test";
import { LocalStore } from "../../packages/storage/src/index";
import { deleteOwnedTestStores } from "./storage";

it("attempts to delete every owned database even when waiting for one transaction fails", async () => {
  const first = new LocalStore(`cleanup-failure-${crypto.randomUUID()}`);
  const second = new LocalStore(`cleanup-success-${crypto.randomUUID()}`);
  try {
    await Promise.all([first.open(), second.open()]);
    const failure = new Error("transaction failed");
    vi.spyOn(first, "transaction").mockRejectedValueOnce(failure);
    await expect(deleteOwnedTestStores([first, second])).rejects.toMatchObject({
      errors: [failure],
    });
    expect(first.isOpen()).toBe(false);
    expect(second.isOpen()).toBe(false);
    const names = (await indexedDB.databases()).map(({ name }) => name);
    expect(names).not.toContain(first.name);
    expect(names).not.toContain(second.name);
  } finally {
    first.close();
    second.close();
    await Promise.all([first.delete(), second.delete()]);
  }
});
