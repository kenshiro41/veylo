import { Store } from "@tanstack/react-store";
import { approvalLifetimeMs, type OobApprovalPayload } from "@veylo/shared";

export type ApprovalSecret = { payload: OobApprovalPayload; deadline: number };

export class ApprovalSecretOwner<T extends ApprovalSecret> {
  readonly store = new Store<T | undefined>(undefined);
  private timer?: ReturnType<typeof setTimeout>;

  current() {
    const value = this.store.state;
    if (value && performance.now() < value.deadline) return value;
    this.clear();
  }

  clear(expected?: string) {
    if (expected && this.store.state?.payload.requestId !== expected) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.store.state) this.store.setState(() => {});
  }

  publish(value: T) {
    this.clear();
    if (performance.now() >= value.deadline) return;
    this.store.setState(() => value);
    this.timer = setTimeout(() => this.clear(), Math.max(0, value.deadline - performance.now()));
  }

  limit(requestId: string, deadline: number) {
    const current = this.current();
    if (current?.payload.requestId !== requestId) return;
    if (deadline >= current.deadline) return;
    clearTimeout(this.timer);
    if (deadline <= performance.now()) {
      this.clear(requestId);
      return;
    }
    this.store.setState(() => ({ ...current, deadline }));
    this.timer = setTimeout(() => this.clear(requestId), Math.max(0, deadline - performance.now()));
  }
}

export const incomingApproval = new ApprovalSecretOwner<ApprovalSecret>();

export function receiveApprovalPayload(payload: OobApprovalPayload) {
  const active = incomingApproval.current();
  if (active?.payload.requestId === payload.requestId) {
    if (active.payload.secret !== payload.secret) {
      incomingApproval.clear(payload.requestId);
      throw new Error("承認情報が一致しません");
    }
    return payload.requestId;
  }
  incomingApproval.publish({ payload, deadline: performance.now() + approvalLifetimeMs });
  return payload.requestId;
}
