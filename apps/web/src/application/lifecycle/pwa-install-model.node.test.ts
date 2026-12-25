import { describe, expect, it } from "vite-plus/test";
import {
  isIosSafariUserAgent,
  isStandaloneDisplayMode,
  resolveInstallState,
} from "@/application/lifecycle/pwa-install-model";

describe("pwa-install-model", () => {
  it("treats display-mode standalone or navigator.standalone as installed", () => {
    expect(isStandaloneDisplayMode({ matchMediaStandalone: true })).toBe(true);
    expect(
      isStandaloneDisplayMode({ matchMediaStandalone: false, navigatorStandalone: true }),
    ).toBe(true);
    expect(isStandaloneDisplayMode({ matchMediaStandalone: false })).toBe(false);
  });

  it("detects iOS and iPadOS Safari while excluding non-Safari iOS browsers and desktop", () => {
    expect(
      isIosSafariUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        5,
      ),
    ).toBe(true);
    expect(
      isIosSafariUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        5,
      ),
    ).toBe(true);
    expect(
      isIosSafariUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        0,
      ),
    ).toBe(false);
    expect(
      isIosSafariUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1",
        5,
      ),
    ).toBe(false);
    for (const token of ["Line/14.0", "FBAN/FBIOS", "FBAV/450.0", "Instagram 300.0", "Twitter"]) {
      expect(
        isIosSafariUserAgent(
          `Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1 ${token}`,
          5,
        ),
      ).toBe(false);
    }
  });

  it("resolves install state priority cleanly without nagging when installed", () => {
    expect(resolveInstallState({ standalone: true, hasPrompt: true, iosSafari: true })).toBe(
      "installed",
    );
    expect(resolveInstallState({ standalone: false, hasPrompt: true, iosSafari: true })).toBe(
      "prompt",
    );
    expect(resolveInstallState({ standalone: false, hasPrompt: false, iosSafari: true })).toBe(
      "ios-manual",
    );
    expect(resolveInstallState({ standalone: false, hasPrompt: false, iosSafari: false })).toBe(
      "unavailable",
    );
  });
});
