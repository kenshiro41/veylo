import { expect, it } from "vite-plus/test";
import { deviceName } from "./device-name";

it.each([
  [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    "Windows · Chrome 142.0.0.0",
  ],
  [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.3595.65",
    "Windows · Edge 142.0.3595.65",
  ],
  [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 OPR/124.0.0.0",
    "Windows · Opera 124.0.0.0",
  ],
  [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
    "macOS · Safari 18.2",
  ],
  [
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
    "iOS (iPhone) · Safari 18.2",
  ],
  [
    "Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
    "iPadOS (iPad) · Safari 18.2",
  ],
  [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
    "iPadOS (iPad) · Safari 18.2",
  ],
  [
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0.7444.77 Mobile/15E148 Safari/604.1",
    "iOS (iPhone) · Chrome 142.0.7444.77",
  ],
  [
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/144.0 Mobile/15E148 Safari/605.1.15",
    "iOS (iPhone) · Firefox 144.0",
  ],
  [
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/142.0.3595.65 Mobile/15E148 Safari/605.1.15",
    "iOS (iPhone) · Edge 142.0.3595.65",
  ],
  [
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36 EdgA/142.0.3595.65",
    "Android · Edge 142.0.3595.65",
  ],
  [
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/136.0.0.0 Mobile Safari/537.36",
    "Android · Samsung Internet 28.0",
  ],
  [
    "Mozilla/5.0 (X11; Linux x86_64; rv:144.0) Gecko/20100101 Firefox/144.0",
    "Linux · Firefox 144.0",
  ],
  [
    "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    "ChromeOS · Chrome 142.0.0.0",
  ],
  ["Chromium/142.0.0.0", "OS不明 · Chromium 142.0.0.0"],
  ["Windows NT 10.0", "Windows · ブラウザ不明"],
])("names %s as %s", (userAgent, expected) => {
  expect(deviceName(userAgent)).toBe(expected);
});

it.each([undefined, "", "unknown", "curl/8.0"])(
  "does not replace an existing name for an unrecognized user agent %j",
  (userAgent) => expect(deviceName(userAgent)).toBeUndefined(),
);

it("keeps the device name within the schema limit for an oversized version", () => {
  expect(deviceName(`Chrome/${"1".repeat(200)}`)).toBe(`OS不明 · Chrome ${"1".repeat(20)}`);
});
