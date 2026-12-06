import { api, type TurnstileWait, TurnstileWaitError } from "@veylo/api-client";

const cancelled = () => new TurnstileWaitError("安全確認を中止しました");
export const failed = () => new TurnstileWaitError("安全確認に失敗しました");
const expired = () => new TurnstileWaitError("登録の安全確認期限が切れました");
const clearanceNotPreserved =
  "安全確認の結果を保持できませんでした。Cookie の設定を確認して再試行してください";

export type Challenge = {
  sitekey: string;
  signal: AbortSignal;
  reject: (error: Error) => void;
  cancel: () => void;
  submit: (token: string) => void;
};

export type ChallengeView =
  | { kind: "active" | "verifying"; challenge: Challenge }
  | { kind: "retry"; message: string };

type Waiter = {
  retry: boolean;
  settle: (error?: Error) => void;
};

export class TurnstileCoordinator {
  private waiters = new Set<Waiter>();
  private controller?: AbortController;
  private sitekey = "";

  constructor(private publish: (view?: ChallengeView) => void) {}

  wait = (sitekey: string, wait: TurnstileWait) => {
    const { signal } = wait;
    if (signal?.aborted) return Promise.reject(cancelled());
    const deadline = wait.kind === "bounded" ? wait.deadline : undefined;
    if (deadline !== undefined && deadline <= performance.now()) return Promise.reject(expired());
    const result = Promise.withResolvers<void>();
    const abort = () => this.leave(waiter, cancelled());
    const expire = () => this.leave(waiter, expired());
    const timeout =
      deadline === undefined ? undefined : setTimeout(expire, deadline - performance.now());
    const waiter: Waiter = {
      retry: wait.kind === "bounded",
      settle: (error) => {
        signal?.removeEventListener("abort", abort);
        clearTimeout(timeout);
        this.waiters.delete(waiter);
        if (error) result.reject(error);
        else result.resolve();
      },
    };
    if (!this.waiters.size) this.sitekey = sitekey;
    this.waiters.add(waiter);
    signal?.addEventListener("abort", abort, { once: true });
    this.activate(wait);
    return result.promise;
  };

  private activate(wait: TurnstileWait) {
    if (this.controller) return;
    if (wait.kind === "bounded" && wait.manualRetry) {
      this.publish({ kind: "retry", message: clearanceNotPreserved });
    } else {
      this.retry();
    }
  }

  retry = () => {
    if (!this.waiters.size || this.controller) return;
    const controller = new AbortController();
    this.controller = controller;
    const finish = (error?: Error) => {
      if (controller.signal.aborted) return;
      controller.abort();
      this.controller = undefined;
      for (const waiter of this.waiters) {
        if (!error || !waiter.retry) waiter.settle(error);
      }
      if (!this.waiters.size) this.clear();
      else if (error) this.publish({ kind: "retry", message: error.message });
    };
    let verifying = false;
    const challenge: Challenge = {
      sitekey: this.sitekey,
      signal: controller.signal,
      reject: finish,
      cancel: () => finish(cancelled()),
      submit: (token) => {
        if (controller.signal.aborted || verifying) return;
        verifying = true;
        this.publish({ kind: "verifying", challenge });
        api.v1.turnstile.verify({ token }, controller.signal).then(
          () => finish(),
          () => finish(failed()),
        );
      },
    };
    this.publish({ kind: "active", challenge });
  };

  abandon = () => {
    for (const waiter of this.waiters) {
      if (waiter.retry) waiter.settle(cancelled());
    }
    if (!this.waiters.size) this.clear();
  };

  private leave(waiter: Waiter, error: Error) {
    waiter.settle(error);
    if (!this.waiters.size) this.clear();
  }

  dispose = () => {
    for (const waiter of this.waiters) waiter.settle(cancelled());
    this.clear();
  };

  private clear() {
    this.controller?.abort();
    this.controller = undefined;
    this.publish();
  }
}
