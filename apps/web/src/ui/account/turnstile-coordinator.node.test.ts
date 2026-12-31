import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  type ChallengeView,
  TurnstileCoordinator,
} from "@/ui/account/turnstile-coordinator.client";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fixture() {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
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
  await expect(Promise.all([pending, other])).resolves.toStrictEqual([undefined, undefined]);
  expect(view()).toBeUndefined();
});

it("lets a normal caller cancel without abandoning the paused registration", async () => {
  const { coordinator, challenge, view } = fixture();
  const pending = coordinator.wait("sitekey", {
    kind: "bounded",
    deadline: performance.now() + 300000,
    manualRetry: false,
  });
  const rejected = expect(pending).rejects.toThrow("中止");
  challenge().cancel();
  const other = coordinator.wait("sitekey", { kind: "challenge" });
  const otherRejected = expect(other).rejects.toThrow("中止");
  challenge().cancel();
  await otherRejected;
  expect(view()?.kind).toBe("retry");
  coordinator.abandon();
  await rejected;
  expect(view()).toBeUndefined();
});

it("expires the registration by monotonic elapsed time despite wall-clock changes", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const { coordinator, challenge, view } = fixture();
  const pending = coordinator.wait("sitekey", {
    kind: "bounded",
    deadline: performance.now() + 1000,
    manualRetry: false,
  });
  const rejected = expect(pending).rejects.toThrow("期限");
  challenge().cancel();
  const other = coordinator.wait("sitekey", { kind: "challenge" });
  vi.setSystemTime(Date.now() + 600000);
  await vi.advanceTimersByTimeAsync(500);
  expect(view()?.kind).toBe("active");
  vi.setSystemTime(Date.now() - 1200000);
  await vi.advanceTimersByTimeAsync(500);
  await rejected;
  challenge().submit("test-token");
  await expect(other).resolves.toBeUndefined();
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
  await expect(pending).resolves.toBeUndefined();
  expect(view()).toBeUndefined();

  const second = coordinator.wait("sitekey", {
    kind: "bounded",
    deadline: performance.now() + 300000,
    manualRetry: true,
  });
  const rejected = expect(second).rejects.toThrow("中止");
  expect(view()?.kind).toBe("retry");
  const other = coordinator.wait("sitekey", { kind: "challenge" });
  expect(view()?.kind).toBe("active");
  challenge().cancel();
  await expect(other).rejects.toThrow("中止");
  expect(view()?.kind).toBe("retry");
  coordinator.abandon();
  await rejected;
  expect(view()).toBeUndefined();
});
