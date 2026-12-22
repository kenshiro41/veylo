import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  promptPwaInstall,
  startPwaInstallTracking,
  usePwaInstall,
} from "@/application/lifecycle/pwa-install.client";

function createPromptEvent(outcome: "accepted" | "dismissed") {
  const prompt = vi.fn(async () => {});
  const event = new Event("beforeinstallprompt", { cancelable: true });
  Object.defineProperty(event, "prompt", { value: prompt });
  Object.defineProperty(event, "userChoice", { value: Promise.resolve({ outcome }) });
  return { event, prompt };
}

function Probe() {
  const state = usePwaInstall();
  return createElement("output", { "data-state": state }, state);
}

describe("pwa-install.client", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("captures beforeinstallprompt, prompts once, and clears on prompt or appinstalled", async () => {
    const stop = startPwaInstallTracking();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      flushSync(() => root.render(createElement(Probe)));
      expect(host.textContent).toBe("unavailable");

      const first = createPromptEvent("accepted");
      flushSync(() => {
        window.dispatchEvent(first.event);
      });
      expect(first.event.defaultPrevented).toBe(true);
      expect(host.textContent).toBe("prompt");

      const outcome = await promptPwaInstall();
      expect(outcome).toBe("accepted");
      expect(first.prompt).toHaveBeenCalledTimes(1);
      expect(host.textContent).toBe("unavailable");
      expect(await promptPwaInstall()).toBe("unavailable");

      const second = createPromptEvent("dismissed");
      flushSync(() => {
        window.dispatchEvent(second.event);
      });
      expect(host.textContent).toBe("prompt");
      flushSync(() => {
        window.dispatchEvent(new Event("appinstalled"));
      });
      expect(host.textContent).toBe("unavailable");
    } finally {
      flushSync(() => root.unmount());
      stop();
    }
  });

  it("restores the deferred prompt on transient prompt() failure and discards it on InvalidStateError", async () => {
    const stop = startPwaInstallTracking();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      flushSync(() => root.render(createElement(Probe)));

      const transientPrompt = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error("user gesture expired"))
        .mockResolvedValueOnce(undefined);
      const transientEvent = new Event("beforeinstallprompt", { cancelable: true });
      Object.defineProperty(transientEvent, "prompt", { value: transientPrompt });
      Object.defineProperty(transientEvent, "userChoice", {
        value: Promise.resolve({ outcome: "accepted" }),
      });

      flushSync(() => {
        window.dispatchEvent(transientEvent);
      });
      expect(host.textContent).toBe("prompt");
      expect(await promptPwaInstall()).toBe("unavailable");
      expect(host.textContent).toBe("prompt");
      expect(await promptPwaInstall()).toBe("accepted");
      expect(transientPrompt).toHaveBeenCalledTimes(2);
      expect(host.textContent).toBe("unavailable");

      const invalidPrompt = vi.fn(async () => {
        throw new DOMException("already used", "InvalidStateError");
      });
      const invalidEvent = new Event("beforeinstallprompt", { cancelable: true });
      Object.defineProperty(invalidEvent, "prompt", { value: invalidPrompt });
      Object.defineProperty(invalidEvent, "userChoice", {
        value: Promise.resolve({ outcome: "dismissed" }),
      });

      flushSync(() => {
        window.dispatchEvent(invalidEvent);
      });
      expect(host.textContent).toBe("prompt");
      expect(await promptPwaInstall()).toBe("unavailable");
      expect(host.textContent).toBe("unavailable");
    } finally {
      flushSync(() => root.unmount());
      stop();
    }
  });
});
