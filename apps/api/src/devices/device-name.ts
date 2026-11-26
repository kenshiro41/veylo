export function deviceName(userAgent = "") {
  // OS versions in User-Agent can be frozen, so only use the OS family.
  const os = (
    [
      [/iPad|Macintosh.*Mobile\//, "iPadOS (iPad)"],
      [/iPhone/, "iOS (iPhone)"],
      [/iPod/, "iOS (iPod)"],
      [/Android/, "Android"],
      [/CrOS/, "ChromeOS"],
      [/Windows/, "Windows"],
      [/Macintosh|Mac OS X/, "macOS"],
      [/Linux/, "Linux"],
    ] as const
  ).find(([pattern]) => pattern.test(userAgent))?.[1];
  let browser;
  for (const [pattern, name] of [
    [/\bEdg(?:e|A|iOS)?\/([\d.]+)/, "Edge"],
    [/\b(?:OPR|OPiOS)\/([\d.]+)/, "Opera"],
    [/\bSamsungBrowser\/([\d.]+)/, "Samsung Internet"],
    [/\b(?:Firefox|FxiOS)\/([\d.]+)/, "Firefox"],
    [/\b(?:Chrome|CriOS)\/([\d.]+)/, "Chrome"],
    [/\bChromium\/([\d.]+)/, "Chromium"],
    [/\bVersion\/([\d.]+).*\bSafari\//, "Safari"],
  ] as const) {
    const match = userAgent.match(pattern);
    if (match) {
      browser = `${name} ${match[1].slice(0, 20)}`;
      break;
    }
  }
  if (os || browser) return `${os ?? "OS不明"} · ${browser ?? "ブラウザ不明"}`;
}
