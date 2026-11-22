import { registerFixtureHooks, encrypted, server, store } from "./sync.fixture";
import { expect, it, vi } from "vite-plus/test";
import { ApiError } from "@veylo/api-client";
import { synchronize } from "./index";
registerFixtureHooks();
it("does not acknowledge a failed request", async () => {
  const db = store();
  await db.save(encrypted());
  const transport = server();
  await expect(
    synchronize(db, {
      ...transport,
      async push() {
        throw new ApiError(401, {});
      },
    }),
  ).rejects.toThrow();
  expect(await db.queue.count()).toBe(1);
});
it("rejects replaying an acknowledged old ciphertext as a new version", async () => {
  const db = store();
  const transport = server();
  const item = encrypted();
  await db.save(item);
  await synchronize(db, transport);
  await expect(db.apply({ ...transport.events[0], cursor: 2, version: 2 })).rejects.toThrow("再送");
});
it("rejects acknowledgements for a different mutation", async () => {
  const db = store();
  const transport = server();
  await db.save(encrypted());
  await expect(
    synchronize(db, {
      ...transport,
      async push(m) {
        return { ...(await transport.push(m)), mutationId: crypto.randomUUID() };
      },
    }),
  ).rejects.toThrow("一致");
  expect(await db.queue.count()).toBe(1);
});

it("syncs an existing outbox when the browser lock API is absent", async () => {
  const db = store();
  const transport = server();
  const item = encrypted();
  await db.save(item);
  vi.stubGlobal("navigator", null);
  try {
    await synchronize(db, transport);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(transport.events.map((event) => event.item)).toEqual([item]);
  expect(await db.queue.count()).toBe(0);
});
