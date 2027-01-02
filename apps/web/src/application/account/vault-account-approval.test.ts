import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  APPROVAL_CONFIRMATION_REQUIRED,
  VaultAccountApproval,
} from "@/application/account/vault-account-approval.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";

afterEach(() => {
  useVault.reset();
  vi.restoreAllMocks();
});

function createFixture() {
  const runtime = new VaultRuntime();
  const userId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const actions = {
    auth: { continuePasskeyOpen: vi.fn(async () => undefined) },
    keys: {
      connectKeys: vi.fn(async () => undefined),
      pendingKeys: vi.fn(async () => undefined),
    },
    lifecycle: { openWithAccessKey: vi.fn(async () => undefined) },
    session: {
      clearPendingPasskey: vi.fn(),
      lockRevokedDevice: vi.fn(async () => undefined),
      pendingUnlockProof: vi.fn(() => undefined),
      refreshSession: vi.fn(async () => ({ userId, deviceId, approved: false, hasGrant: false })),
      refreshSessionStatus: vi.fn<
        ConstructorParameters<typeof VaultAccountApproval>[1]["session"]["refreshSessionStatus"]
      >(async () => ({
        status: "pending",
        session: { userId, deviceId, approved: false, hasGrant: false },
      })),
    },
    sync: {
      reportSyncFailure: vi.fn(),
      syncInBackground: vi.fn(),
      syncNow: vi.fn(async () => undefined),
    },
    transition: { assertNotLocked: vi.fn() },
  };
  const approval = new VaultAccountApproval(runtime, actions);
  return { runtime, userId, deviceId, actions, approval };
}

it("guards startOobApproval automatic preconditions and confirmDeviceApproval inputs", async () => {
  const { runtime, userId, deviceId, actions, approval } = createFixture();

  // Automatic startOobApproval returns early when no session, approved, no request, or no proof
  useVault.reset({ phase: "locked", session: null });
  await approval.startOobApproval(true);

  useVault.reset({
    phase: "locked",
    session: { userId, deviceId, approved: false },
    approvalRequest: {
      userId,
      deviceId,
      fingerprint: "A".repeat(43),
      nonce: "B".repeat(43),
    },
  });
  await approval.startOobApproval(true);
  expect(actions.session.pendingUnlockProof).toHaveBeenCalledTimes(1);

  // Empty confirmation without oobApproval throws
  await expect(approval.confirmDeviceApproval("   ")).rejects.toThrow(
    APPROVAL_CONFIRMATION_REQUIRED,
  );

  // sessionGeneration change during refreshSession throws
  actions.session.refreshSession.mockImplementationOnce(async () => {
    runtime.sessionGeneration++;
    return { userId, deviceId, approved: false, hasGrant: false };
  });
  await expect(approval.confirmDeviceApproval("some-code")).rejects.toThrow(
    "端末またはセッションが変更されました",
  );

  // Unapproved session after refresh throws
  await expect(approval.confirmDeviceApproval("some-code")).rejects.toThrow(
    "承認済みの端末でこの端末を承認してください",
  );
});

it("handles checkApproval and handlePendingApprovalOutcome across pending, expired, stale, and confirmed states", async () => {
  const { runtime, userId, deviceId, actions, approval } = createFixture();
  const pendingSession = { userId, deviceId, approved: false };
  const approvedSession = { userId, deviceId, approved: true, hasGrant: true };
  const approvedNoGrant = { userId, deviceId, approved: true, hasGrant: false };

  // Pending clears stale approvalNotice
  useVault.reset({
    phase: "locked",
    session: pendingSession,
    approvalNotice: "old notice",
  });
  expect(await approval.checkApproval()).toBe(false);
  expect(useVault.getState().approvalNotice).toBeUndefined();

  // Expired sets invalid notice when wasPending
  actions.session.refreshSessionStatus.mockResolvedValueOnce({ status: "expired" });
  expect(await approval.handlePendingApprovalOutcome("revoked")).toBe("expired");
  expect(useVault.getState().approvalNotice).toContain(
    "承認リクエストは拒否されたか、無効になりました",
  );

  // Stale returns boolean approved for checkApproval and "confirmed" for handlePendingApprovalOutcome
  useVault.setState({ session: approvedSession });
  actions.session.refreshSessionStatus.mockResolvedValueOnce({ status: "stale" });
  expect(await approval.checkApproval()).toBe(true);

  actions.session.refreshSessionStatus.mockResolvedValueOnce({ status: "stale" });
  expect(await approval.handlePendingApprovalOutcome("approved")).toBe("confirmed");

  // Confirmed with pending -> runs syncNow + continuePasskeyOpen and sets missing-grant notice
  useVault.reset({ phase: "locked", session: approvedNoGrant });
  actions.session.refreshSessionStatus.mockResolvedValueOnce({
    status: "approved",
    session: approvedNoGrant,
  });
  expect(await approval.handlePendingApprovalOutcome("approved")).toBe("confirmed");
  expect(actions.sync.syncNow).toHaveBeenCalledTimes(1);
  expect(actions.auth.continuePasskeyOpen).toHaveBeenCalledTimes(1);
  expect(useVault.getState().approvalNotice).toContain("鍵共有がまだ保存されていないため");

  // Subsequent confirmed with hasGrant upgrades missing-grant notice to passkey notice
  useVault.setState({ session: approvedSession });
  actions.session.refreshSessionStatus.mockResolvedValueOnce({
    status: "approved",
    session: approvedSession,
  });
  expect(await approval.checkApproval()).toBe(true);
  expect(useVault.getState().approvalNotice).toContain(
    "パスキーで再認証して保管庫を解除してください",
  );

  // Confirmed while approvalRequest still present sets APPROVAL_CONFIRMATION_REQUIRED
  useVault.setState({
    approvalRequest: {
      userId,
      deviceId,
      fingerprint: "A".repeat(43),
      nonce: "B".repeat(43),
    },
  });
  actions.session.refreshSessionStatus.mockResolvedValueOnce({
    status: "approved",
    session: approvedSession,
  });
  expect(await approval.checkApproval()).toBe(true);
  expect(useVault.getState().approvalNotice).toBe(APPROVAL_CONFIRMATION_REQUIRED);

  // Confirmed when already open clears approvalNotice
  useVault.setState({ phase: "open", approvalRequest: undefined });
  actions.session.refreshSessionStatus.mockResolvedValueOnce({
    status: "approved",
    session: approvedSession,
  });
  expect(await approval.checkApproval()).toBe(true);
  expect(useVault.getState().approvalNotice).toBeUndefined();

  // Error during completeApprovedCheck reports via reportSyncFailure when reportUnlockError = true
  const syncError = new Error("sync boom");
  actions.sync.syncNow.mockRejectedValueOnce(syncError);
  actions.session.refreshSessionStatus.mockResolvedValueOnce({
    status: "approved",
    session: approvedSession,
  });
  expect(await approval.handlePendingApprovalOutcome("approved")).toBe("confirmed");
  expect(actions.sync.reportSyncFailure).toHaveBeenCalledWith(syncError);

  // Error rethrows when reportUnlockError = false (checkApproval)
  actions.sync.syncNow.mockRejectedValueOnce(syncError);
  actions.session.refreshSessionStatus.mockResolvedValueOnce({
    status: "approved",
    session: approvedSession,
  });
  await expect(approval.checkApproval()).rejects.toThrow("sync boom");

  // Generation change during refreshSessionStatus returns stale
  actions.session.refreshSessionStatus.mockImplementationOnce(async () => {
    runtime.lockGeneration++;
    return { status: "approved", session: approvedSession };
  });
  expect(await approval.checkApproval()).toBe(true);
});
