import type { Mutation, SyncEvent } from "@veylo/shared";

export interface ItemRepository {
  push(
    userId: string,
    mutation: Mutation,
  ): Promise<
    { ok: true; event: SyncEvent } | { ok: false; item: SyncEvent["item"]; version: number }
  >;
  pull(
    userId: string,
    cursor: number,
  ): Promise<{ events: SyncEvent[]; cursor: number; more: boolean }>;
}
