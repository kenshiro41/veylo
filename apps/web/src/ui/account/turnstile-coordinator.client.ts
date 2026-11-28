import { api, type TurnstileWait, TurnstileWaitError } from "@veylo/api-client";

export const cancelled = () => new TurnstileWaitError("安全確認を中止しました");
export const failed = () => new TurnstileWaitError("安全確認に失敗しました。もう一度お試しください");
const expired = () => new TurnstileWaitError("登録の安全確認期限が切れました");

export type Challenge = {
  sitekey: string;
  signal: AbortSignal;
  resolve: () => void;
  reject: (error: Error) => void;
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

  constructor(private publish: (view: ChallengeView | undefined) => void) {}

  wait = (sitekey: string, { signal, retryUntil }: TurnstileWait) => {
    if (signal?.aborted) return Promise.reject(cancelled());
    if (retryUntil !== undefined && retryUntil <= Date.now())
      return Promise.reject(expired());
    const result = Promise.withResolvers<void>();
    const abort = () => this.leave(waiter, cancelled());
    const expire = () => this.leave(waiter, expired());
    const timeout =
      retryUntil === undefined ? undefined : setTimeout(expire, retryUntil - Date.now());
    const waiter: Waiter = {
      retry: retryUntil !== undefined,
      settle: (error) => {
        signal?.removeEventListener("abort", abort);
        clearTimeout(timeout);
        this.waiters.delete(waiter);
        if (error) result.reject(error);
        else result.resolve();
      },
    };
    const first = !this.waiters.size;
    this.waiters.add(waiter);
    signal?.addEventListener("abort", abort, { once: true });
    if (first) {
      this.sitekey = sitekey;
      this.retry();
    }
    return result.promise;
  };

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
      resolve: () => finish(),
      reject: finish,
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
    this.reconcile();
  };

  private leave(waiter: Waiter, error: Error) {
    waiter.settle(error);
    this.reconcile();
  }

  private reconcile() {
    if (!this.waiters.size) this.clear();
    else if (!this.controller && !Array.from(this.waiters).some((waiter) => waiter.retry))
      this.retry();
  }

  dispose = () => {
    for (const waiter of this.waiters) waiter.settle(cancelled());
    this.clear();
  };

  private clear() {
    this.controller?.abort();
    this.controller = undefined;
    this.publish(undefined);
  }
}
