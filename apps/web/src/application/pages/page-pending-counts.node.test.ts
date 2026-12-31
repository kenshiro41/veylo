import { expect, it, vi } from "vite-plus/test";
import { awaitPendingCounts } from "@/application/pages/page-pending-counts.client";
import { VaultRuntime } from "@/application/vault-state.client";

function counts() {
  const pendingCount = vi.fn(async () => 2);
  const conflictCount = vi.fn(async () => 1);
  return {
    pendingCount,
    conflictCount,
    actions: { pendingCount, conflictCount },
  };
}

it("waits for the current writes before reading counts", async () => {
  const runtime = new VaultRuntime();
  const { pendingCount, conflictCount, actions } = counts();
  const deferred = Promise.withResolvers<void>();
  runtime.writes = deferred.promise;
  const result = awaitPendingCounts(runtime, actions);
  expect(pendingCount).not.toHaveBeenCalled();
  expect(conflictCount).not.toHaveBeenCalled();
  deferred.resolve();
  await expect(result).resolves.toStrictEqual({ pending: 2, conflicts: 1 });
  expect(pendingCount).toHaveBeenCalledTimes(1);
  expect(conflictCount).toHaveBeenCalledTimes(1);
});

it("retries both counts when a new write is queued during counting", async () => {
  const runtime = new VaultRuntime();
  const { pendingCount, conflictCount, actions } = counts();
  const deferred = Promise.withResolvers<void>();
  pendingCount
    .mockImplementationOnce(async () => {
      runtime.writes = deferred.promise;
      return 2;
    })
    .mockResolvedValue(3);
  conflictCount.mockResolvedValueOnce(1).mockResolvedValue(2);
  const result = awaitPendingCounts(runtime, actions);
  await Promise.resolve();
  deferred.resolve();
  await expect(result).resolves.toStrictEqual({ pending: 3, conflicts: 2 });
  expect(pendingCount).toHaveBeenCalledTimes(2);
  expect(conflictCount).toHaveBeenCalledTimes(2);
});

it("reads counts after a rejected write but propagates count failures", async () => {
  const runtime = new VaultRuntime();
  const { pendingCount, actions } = counts();
  runtime.writes = Promise.reject(new Error("write failed"));
  await expect(awaitPendingCounts(runtime, actions)).resolves.toStrictEqual({
    pending: 2,
    conflicts: 1,
  });
  pendingCount.mockRejectedValueOnce(new Error("count failed"));
  await expect(awaitPendingCounts(runtime, actions)).rejects.toThrow("count failed");
});
