export type PwaInstallState = "installed" | "prompt" | "ios-manual" | "unavailable";

export function isStandaloneDisplayMode(input: {
  matchMediaStandalone: boolean;
  navigatorStandalone?: boolean;
}): boolean {
  return input.matchMediaStandalone || Boolean(input.navigatorStandalone);
}

/** Detect Safari on iOS/iPadOS where beforeinstallprompt is unavailable. */
export function isIosSafariUserAgent(ua: string, maxTouchPoints: number): boolean {
  const isIosDevice = /iPad|iPhone|iPod/u.test(ua) || (/Macintosh/u.test(ua) && maxTouchPoints > 1);
  if (!isIosDevice) return false;
  if (/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|Line\/|FBAN|FBAV|Instagram|Twitter/u.test(ua)) {
    return false;
  }
  return /Safari/u.test(ua);
}

export function resolveInstallState(input: {
  standalone: boolean;
  hasPrompt: boolean;
  iosSafari: boolean;
}): PwaInstallState {
  if (input.standalone) return "installed";
  if (input.hasPrompt) return "prompt";
  if (input.iosSafari) return "ios-manual";
  return "unavailable";
}
