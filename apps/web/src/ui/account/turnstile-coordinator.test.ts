import { afterEach, expect, it, jest, mock } from "bun:test";
import {
  type ChallengeView,
  TurnstileCoordinator,
} from "@/ui/account/turnstile-coordinator.client";

const originalFetch = globalThis.fetch;

afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
});

function fixture() {
  const fetch = mock(async () => Response.json({ ok: true }));
  Object.assign(globalThis, { fetch });
  let view: ChallengeView | undefined;
  const coordinator = new TurnstileCoordinator((next) => {
    view = next;
  });
  const challenge = () => {
    if (view?.kind !== "active") throw new Error("No active challenge");
    return view.challenge;
  };
  return { coordinator, challenge, view: () => view };
}

it("starts a fresh challenge for a normal caller arriving during a paused registration", async () => {
  const { coordinator, challenge, view } = fixture();
  const pending = coordinator.wait("sitekey", {
    kind: "bounded",
    deadline: performance.now() + 300000,
    manualRetry: false,
  });
  challenge().cancel();
  expect(view()?.kind).toBe("retry");
  const other = coordinator.wait("sitekey", { kind: "challenge" });
  challenge().submit("test-token");
  expect(await Promise.all([pending, other])).toEqual([undefined, undefined]);
  expect(view()).toBeUndefined();
});

it("lets a normal caller cancel without abandoning the paused registration", () => {
  const { coordinator, challenge, view } = fixture();
  const pending = coordinator.wait("sitekey", {
    kind: "bounded",
    deadline: performance.now() + 300000,
    manualRetry: false,
  });
  challenge().cancel();
  const other = coordinator.wait("sitekey", { kind: "challenge" });
  challenge().cancel();
  expect(other).rejects.toThrow("中止");
  expect(view()?.kind).toBe("retry");
  coordinator.abandon();
  expect(pending).rejects.toThrow("中止");
  expect(view()).toBeUndefined();
});

it("expires the registration by monotonic elapsed time despite wall-clock changes", async () => {
  jest.useFakeTimers();
  const { coordinator, challenge, view } = fixture();
  const pending = coordinator.wait("sitekey", {
    kind: "bounded",
    deadline: performance.now() + 1000,
    manualRetry: false,
  });
  challenge().cancel();
  const other = coordinator.wait("sitekey", { kind: "challenge" });
  jest.setSystemTime(Date.now() + 600000);
  jest.advanceTimersByTime(500);
  expect(view()?.kind).toBe("active");
  jest.setSystemTime(Date.now() - 1200000);
  jest.advanceTimersByTime(500);
  expect(pending).rejects.toThrow("期限");
  challenge().submit("test-token");
  expect(await other).toBeUndefined();
  expect(view()).toBeUndefined();
});

it("pauses without starting a widget for bounded manualRetry, then allows retry, abandon, or independent callers", async () => {
  const { coordinator, challenge, view } = fixture();
  const pending = coordinator.wait("sitekey", {
    kind: "bounded",
    deadline: performance.now() + 300000,
    manualRetry: true,
  });
  expect(view()?.kind).toBe("retry");
  coordinator.retry();
  expect(view()?.kind).toBe("active");
  challenge().submit("test-token");
  expect(await pending).toBeUndefined();
  expect(view()).toBeUndefined();

  const second = coordinator.wait("sitekey", {
    kind: "bounded",
    deadline: performance.now() + 300000,
    manualRetry: true,
  });
  expect(view()?.kind).toBe("retry");
  const other = coordinator.wait("sitekey", { kind: "challenge" });
  expect(view()?.kind).toBe("active");
  challenge().cancel();
  expect(other).rejects.toThrow("中止");
  expect(view()?.kind).toBe("retry");
  coordinator.abandon();
  expect(second).rejects.toThrow("中止");
  expect(view()).toBeUndefined();
});
