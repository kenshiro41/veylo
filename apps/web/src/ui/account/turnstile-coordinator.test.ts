import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  type ChallengeView,
  TurnstileCoordinator,
  cancelled,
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

it("pauses registration on failure and expires its wait without cancelling unrelated requests", async () => {
  vi.useFakeTimers();
  const { coordinator, challenge, view } = fixture();
  const pending = coordinator.wait("sitekey", { retryUntil: Date.now() + 1000 });
  const rejected = expect(pending).rejects.toThrow("期限");
  challenge().reject(cancelled());
  expect(view()?.kind).toBe("retry");
  const other = coordinator.wait("sitekey", {});
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
  challenge().submit("test-token");
  await expect(other).resolves.toBeUndefined();
  expect(view()).toBeUndefined();
});

it("abandoning a paused registration releases its wait and leaves other callers independent", async () => {
  const { coordinator, challenge, view } = fixture();
  const pending = coordinator.wait("sitekey", { retryUntil: Date.now() + 300000 });
  const rejected = expect(pending).rejects.toThrow("中止");
  challenge().reject(cancelled());
  expect(view()?.kind).toBe("retry");
  const other = coordinator.wait("sitekey", {});
  coordinator.abandon();
  await rejected;
  challenge().submit("test-token");
  await expect(other).resolves.toBeUndefined();
  expect(view()).toBeUndefined();
});
