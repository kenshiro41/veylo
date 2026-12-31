import { expect, it } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import { decryptAttachment, encryptAttachment, encryptItem, decryptItem } from "./index";
import { openKeyHistory, sealKeyHistorySegment } from "./key-history";
import { aes, random } from "./primitives";

function segmentLoader(
  updated: KeyHistorySegment,
  previous: Partial<KeyHistorySegment> | undefined,
) {
  const byVersion = new Map<number, Partial<KeyHistorySegment> | undefined>([
    [3, updated],
    [2, previous],
  ]);
  return async (head: { keyVersion: number }) => byVersion.get(head.keyVersion);
}

it.for([
  ["personal", 2],
  ["workspace", 1],
] as const)(
  "migrates a full %s legacy history and retains old data without exposing future keys",
  async ([kind, step]) => {
    const scope = { kind, vaultId: crypto.randomUUID() };
    const versions = Array.from({ length: 101 }, (_, index) => index * step + 1);
    const lastVersion = versions[100];
    const raw = new Map(versions.map((version) => [version, random()]));
    const oldest = await aes(requireValue(raw.get(1)));
    const retired = await aes(requireValue(raw.get(lastVersion)));
    const currentRaw = random();
    const current = await aes(currentRaw);
    const next = await aes(random());
    const migrated = await sealKeyHistorySegment(
      current,
      { ...scope, keyVersion: lastVersion + 1, previous: null },
      raw,
    );
    const updated = await sealKeyHistorySegment(
      next,
      { ...scope, keyVersion: lastVersion + 2, previous: migrated.head },
      new Map([[lastVersion + 1, currentRaw]]),
    );
    const draft = await encryptItem(oldest, scope.vaultId, 1, crypto.randomUUID(), {
      title: "draft",
    });
    const attachment = await encryptAttachment(
      retired,
      scope.vaultId,
      lastVersion,
      new Uint8Array([1, 2]),
    );
    const saved = await encryptItem(next, scope.vaultId, lastVersion + 2, draft.id, {
      title: "after",
    });
    const segments = new Map([migrated, updated].map((segment) => [segment.head.digest, segment]));
    const load = async ({ digest }: { digest: string }) => segments.get(digest);

    const recovered = await openKeyHistory(next, scope, updated.head, load);
    expect([...recovered.keys()].toSorted((a, b) => a - b)).toStrictEqual([
      ...versions,
      lastVersion + 1,
    ]);
    expect(await decryptItem(requireValue(recovered.get(1)), draft)).toStrictEqual({
      title: "draft",
    });
    const keys = new Map([
      [`${scope.vaultId}:${lastVersion}`, requireValue(recovered.get(lastVersion))],
    ]);
    expect(await decryptAttachment(keys, attachment)).toStrictEqual(new Uint8Array([1, 2]));
    await expect(decryptItem(retired, saved)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
    await expect(openKeyHistory(retired, scope, migrated.head, load)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
    await expect(openKeyHistory(current, scope, updated.head, load)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
    expect(updated.envelope.data).toHaveLength(64);
  },
);

it("rejects a replaced or missing predecessor and can retry against the original chain", async () => {
  const scope = { kind: "workspace", vaultId: crypto.randomUUID() } as const;
  const retired = random();
  const currentRaw = random();
  const current = await aes(currentRaw);
  const next = await aes(random());
  const root = { ...scope, keyVersion: 2, previous: null };
  const original = await sealKeyHistorySegment(current, root, new Map([[1, retired]]));
  const updated = await sealKeyHistorySegment(
    next,
    { ...scope, keyVersion: 3, previous: original.head },
    new Map([[2, currentRaw]]),
  );
  const replacement = await sealKeyHistorySegment(current, root, new Map([[1, random()]]));
  const invalid = { name: "ValiError" };
  const mismatch = { message: "鍵履歴が一致しません" };
  const variants: [Partial<KeyHistorySegment> | undefined, typeof mismatch | typeof invalid][] = [
    [undefined, invalid],
    [replacement, mismatch],
    [{ ...replacement, head: original.head }, mismatch],
    [{ ...original, keyVersions: [1, 1] }, invalid],
    [{ ...original, vaultId: crypto.randomUUID() }, mismatch],
    [{ ...original, kind: "personal" }, mismatch],
  ];
  for (const [predecessor, expectedError] of variants) {
    await expect(
      openKeyHistory(next, scope, updated.head, segmentLoader(updated, predecessor)),
    ).rejects.toMatchObject(expectedError);
  }

  const recovered = await openKeyHistory(
    next,
    scope,
    updated.head,
    segmentLoader(updated, original),
  );
  expect([...recovered.keys()]).toStrictEqual([2, 1]);
});
