import { afterEach, expect, it, vi } from "vite-plus/test";
import { useVault } from "@/application/vault-state.client";
import { api, ApiError } from "@veylo/api-client";
import { session, setupStatus } from "./vault-sync-status.fixture";
afterEach(() => {
  vi.restoreAllMocks();
  useVault.reset();
});
it("leaves verification queued without recursively probing a failed session check", async () => {
  const { status } = setupStatus();
  const probe = vi.spyOn(api.v1, "me").mockRejectedValue(new TypeError("offline"));
  const expired = new ApiError(401, { error: "SESSION_EXPIRED" });
  const work = { verifySession: false };
  const failure = await status.checkSessionFailure(expired, session, 0, work);
  expect(failure).toBeInstanceOf(TypeError);
  expect(work.verifySession).toBe(true);
  expect(await status.checkSessionFailure(expired, session, 0, work)).toBe(expired);
  expect(probe).toHaveBeenCalledTimes(1);
  probe.mockResolvedValue(session);
  await status.verifySession(work, session);
  expect(work.verifySession).toBe(false);
});

it.for([
  {
    error: new ApiError(401, { error: "DEVICE_REVOKED" }),
    lock: 1,
    clear: 0,
    retry: false,
    expected: "同期済み",
  },
  {
    error: new ApiError(401, { error: "SESSION_CHANGED" }),
    lock: 0,
    clear: 1,
    retry: false,
    expected: "同期済み",
  },
  {
    error: new TypeError("offline"),
    lock: 0,
    clear: 0,
    retry: true,
    expected: "同期を再試行します",
  },
])(
  "handles sync failure $error only in the matching account",
  async ({ error, lock, clear, retry, expected }) => {
    const { status, account, runtime } = setupStatus();
    const before = "同期済み";
    useVault.setState({ syncStatus: before });
    expect(status.shouldRequeueOnError(error, 0, session, 0)).toBe(retry);
    await status.handleRunSyncError(error, session, 0, 0);
    expect(useVault.getState().syncStatus).toBe(expected);
    runtime.accountGeneration++;
    useVault.setState({ syncStatus: before });
    expect(status.shouldRequeueOnError(error, 0, session, 0)).toBe(false);
    await status.handleRunSyncError(error, session, 0, 0);
    expect(useVault.getState().syncStatus).toBe(before);
    expect(account.lockRevokedDevice).toHaveBeenCalledTimes(lock);
    expect(account.clearCloudSession).toHaveBeenCalledTimes(clear);
  },
);
