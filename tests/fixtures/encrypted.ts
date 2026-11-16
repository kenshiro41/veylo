import type { EncryptedItem, SyncEvent } from "../../packages/shared/src/index";

export function encryptedItem(overrides: Partial<EncryptedItem> = {}): EncryptedItem {
  return {
    id: crypto.randomUUID(),
    vaultId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    cryptoVersion: 1,
    keyVersion: 1,
    updatedAt: 1_700_000_000_000,
    deleted: false,
    wrappedKey: { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
    content: { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
    ...overrides,
  };
}

export function syncEvent(item = encryptedItem(), version = 1, cursor = version): SyncEvent {
  return { item, mutationId: item.revisionId, version, cursor };
}

export function syncPullResponse(path: string, events: SyncEvent[]) {
  const cursor = Number(new URL(path, "http://localhost").searchParams.get("cursor"));
  const page = events.filter((event) => event.cursor > cursor);
  return Response.json({ events: page, cursor: page.at(-1)?.cursor ?? cursor, more: false });
}
