import { afterEach, vi } from "vite-plus/test";
import { ApiError } from "@veylo/api-client";
import { type Mutation, type SyncEvent } from "@veylo/shared";
import { LocalStore } from "@veylo/storage";
import { encryptedItem } from "../../../tests/fixtures/encrypted";
import { requireValue } from "../../../tests/fixtures/required";
import { deleteOwnedTestStore } from "../../../tests/fixtures/storage";
export const vaultId = crypto.randomUUID();
export const encrypted = (id: string = crypto.randomUUID()) =>
  encryptedItem({ id, vaultId, updatedAt: Date.now() });
export function server() {
  const events: SyncEvent[] = [];
  const items = new Map<string, SyncEvent>();
  return {
    events,
    items,
    async push(m: Mutation) {
      const retry = events.find((e) => e.mutationId === m.id);
      if (retry) return retry;
      const current = items.get(m.item.id);
      if ((current?.version ?? 0) !== m.baseVersion)
        throw new ApiError(409, {
          item: requireValue(current).item,
          version: requireValue(current).version,
        });
      const event = {
        cursor: events.length + 1,
        mutationId: m.id,
        version: m.baseVersion + 1,
        item: m.item,
      };
      events.push(event);
      items.set(m.item.id, event);
      return event;
    },
    async pull(cursor: number) {
      const page = events.filter((e) => e.cursor > cursor);
      return { events: page, cursor: page.at(-1)?.cursor ?? cursor, more: false };
    },
  };
}
const stores: LocalStore[] = [];
export function store() {
  const db = new LocalStore(`veylo-test-${crypto.randomUUID()}`);
  stores.push(db);
  return db;
}
const afterEachFixture1 = async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const db of stores.splice(0)) await deleteOwnedTestStore(db);
};
export function registerFixtureHooks() {
  afterEach(afterEachFixture1);
}
