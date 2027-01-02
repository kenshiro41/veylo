import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { SettingsInstallAction } from "./settings-install.client";

const fixture = vi.hoisted(() => ({
  state: "unavailable" as "installed" | "unavailable" | "prompt" | "ios-instructions",
  promptPwaInstall: vi.fn<() => Promise<void>>(),
}));

vi.mock("@/application/lifecycle/pwa-install.client", () => ({
  usePwaInstall: () => fixture.state,
  promptPwaInstall: fixture.promptPwaInstall,
}));

afterEach(() => {
  fixture.state = "unavailable";
  fixture.promptPwaInstall.mockReset();
});

it("hides when installed or unavailable, prompts install when available, and shows iOS instructions otherwise", async () => {
  fixture.promptPwaInstall.mockResolvedValue();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    fixture.state = "installed";
    flushSync(() => root.render(<SettingsInstallAction />));
    expect(host.innerHTML).toBe("");

    fixture.state = "unavailable";
    flushSync(() => root.render(<SettingsInstallAction />));
    expect(host.innerHTML).toBe("");

    fixture.state = "prompt";
    flushSync(() => root.render(<SettingsInstallAction />));
    const button = requireValue(host.querySelector("button"));
    expect(button.textContent).toContain("アプリをインストール");
    flushSync(() => button.click());
    await vi.waitFor(() => {
      expect(fixture.promptPwaInstall).toHaveBeenCalledTimes(1);
    });

    fixture.state = "ios-instructions";
    flushSync(() => root.render(<SettingsInstallAction />));
    expect(host.textContent).toContain("ホーム画面に追加");
  } finally {
    root.unmount();
    host.remove();
  }
});
