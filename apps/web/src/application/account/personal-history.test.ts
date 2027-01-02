import { afterEach, expect, it, vi } from "vite-plus/test";
import { type KeyBundle } from "@veylo/shared";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import { LocalStore } from "@veylo/storage";
import {
  collectPersonalHistory,
  openPersonalHistory,
  writePersonalHistory,
} from "./personal-history.client";

const fixture = vi.hoisted(() => ({
  collectKeyHistory: vi.fn(),
  fetchKeyHistory: vi.fn(),
  readKeyHistory: vi.fn(),
  writeKeyHistory: vi.fn(),
  historyApi: vi.fn(),
}));

vi.mock("@/application/key-history.client", () => ({
  collectKeyHistory: fixture.collectKeyHistory,
  fetchKeyHistory: fixture.fetchKeyHistory,
  readKeyHistory: fixture.readKeyHistory,
  writeKeyHistory: fixture.writeKeyHistory,
}));

vi.mock("@veylo/api-client", () => ({
  api: { v1: { keys: { history: fixture.historyApi } } },
}));

const store = new LocalStore("personal-history-test");

function makeSegment(vaultId: string, keyVersion: number, digest: string): KeyHistorySegment {
  return {
    v: 1,
    kind: "personal",
    vaultId,
    head: { keyVersion, digest },
    previous: null,
    keyVersions: [keyVersion],
    envelope: { v: 1, iv: "A".repeat(16), data: "B".repeat(32) },
  };
}

function makeBundle(vaultId: string, keyVersion: number, history?: KeyHistorySegment): KeyBundle {
  return {
    v: 1,
    id: "acc-1",
    kdf: null,
    vaults: [
      {
        id: vaultId,
        kind: "notes",
        keyVersion,
        master: { v: 1, iv: "A".repeat(16), data: "B".repeat(32) },
        recovery: { v: 1, iv: "A".repeat(16), data: "B".repeat(32) },
        previous: [],
        ...(history ? { history } : {}),
      },
    ],
  };
}

afterEach(() => {
  fixture.collectKeyHistory.mockReset();
  fixture.fetchKeyHistory.mockReset();
  fixture.readKeyHistory.mockReset();
  fixture.writeKeyHistory.mockReset();
});

it("writes and collects personal history heads alongside loaded segments", async () => {
  const seg1 = makeSegment("v1", 1, "d1");
  const seg2 = makeSegment("v1", 2, "d2");
  const bundle = makeBundle("v1", 2, seg2);
  fixture.writeKeyHistory.mockResolvedValue(undefined);
  fixture.collectKeyHistory.mockResolvedValue([seg2]);

  await writePersonalHistory(store, bundle, [seg1]);
  expect(fixture.writeKeyHistory).toHaveBeenCalledExactlyOnceWith(store, [seg1, seg2]);

  const collected = await collectPersonalHistory(store, bundle);
  expect(collected).toStrictEqual([seg2]);
  expect(fixture.collectKeyHistory).toHaveBeenCalledExactlyOnceWith(store, [seg2]);
});

it("opens personal history via local reader when not pending", async () => {
  const localReader = vi.fn();
  fixture.readKeyHistory.mockReturnValue(localReader);
  const opened = new Map<string, CryptoKey>();
  const bundle = makeBundle("v1", 1);

  const result = await openPersonalHistory(
    store,
    { local: bundle, next: bundle, pending: false },
    async (load) => {
      expect(load).toBe(localReader);
      return { opened };
    },
  );
  expect(result.opened).toBe(opened);
  expect(result.history).toBeUndefined();
});

it("verifies history continuity when pending and clears opened keys on history replacement", async () => {
  const head1 = makeSegment("v1", 1, "d1");
  const head2 = makeSegment("v1", 2, "d2");
  const localBundle = makeBundle("v1", 1, head1);
  const nextBundle = makeBundle("v1", 2, head2);
  const loadFn = vi.fn();
  const visited = vi.fn(() => true);
  const used = [head1, head2];
  fixture.fetchKeyHistory.mockReturnValue({ load: loadFn, visited, used });

  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const openedOk = new Map<string, CryptoKey>([["v1", key]]);
  const ok = await openPersonalHistory(
    store,
    { local: localBundle, next: nextBundle, pending: true },
    async (load) => {
      expect(load).toBe(loadFn);
      return { opened: openedOk };
    },
  );
  expect(ok.history).toBe(used);
  expect(openedOk.size).toBe(1);

  // Replacement detected: visited returns false -> throws and clears opened keys
  visited.mockReturnValue(false);
  const openedBad = new Map<string, CryptoKey>([["v1", key]]);
  await expect(
    openPersonalHistory(
      store,
      { local: localBundle, next: nextBundle, pending: true },
      async () => ({ opened: openedBad }),
    ),
  ).rejects.toThrow("鍵履歴の差し替えを検出しました");
  expect(openedBad.size).toBe(0);
});
