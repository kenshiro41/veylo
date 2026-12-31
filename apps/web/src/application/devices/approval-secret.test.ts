import { expect, it, vi } from "vite-plus/test";
import {
  ApprovalSecretOwner,
  incomingApproval,
  receiveApprovalPayload,
} from "./approval-secret.client";

it("shortens the lifetime to authenticated expiry without extending it", () => {
  vi.useFakeTimers();
  try {
    const owner = new ApprovalSecretOwner();
    const payload = { requestId: "request", secret: "secret" };
    const deadline = performance.now() + 5_000;
    owner.publish({ payload, deadline });
    owner.limit(payload.requestId, deadline + 5_000);
    expect(owner.current()?.deadline).toBe(deadline);
    owner.limit(payload.requestId, deadline - 4_000);
    expect(owner.current()?.deadline).toBe(deadline - 4_000);
    vi.advanceTimersByTime(2_000);
    expect(owner.store.state).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("does not let a stale owner clear a replacement request", () => {
  const owner = new ApprovalSecretOwner();
  const deadline = performance.now() + 5_000;
  owner.publish({ payload: { requestId: "first", secret: "first" }, deadline });
  owner.publish({ payload: { requestId: "second", secret: "second" }, deadline });
  owner.clear("first");
  expect(owner.current()?.payload.requestId).toBe("second");
  owner.clear();
  expect(owner.store.state).toBeUndefined();
});

it("does not extend the received secret lifetime when the same request is scanned again", () => {
  vi.useFakeTimers();
  try {
    const payload = { requestId: "request", secret: "secret" };
    receiveApprovalPayload(payload);
    const deadline = incomingApproval.current()?.deadline;
    vi.advanceTimersByTime(1_000);
    receiveApprovalPayload({ ...payload });
    expect(incomingApproval.current()?.deadline).toBe(deadline);
    expect(() => receiveApprovalPayload({ ...payload, secret: "different" })).toThrow(
      "承認情報が一致しません",
    );
    expect(incomingApproval.current()).toBeUndefined();
  } finally {
    incomingApproval.clear();
    vi.useRealTimers();
  }
});
