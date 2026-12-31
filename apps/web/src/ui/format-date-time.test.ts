import { expect, it } from "vite-plus/test";
import { formatDateTime } from "./format-date-time";

it("端末の現地日時をゼロ埋めし、深夜は00時で表示する", () => {
  expect(formatDateTime(new Date(2026, 0, 2, 0, 4, 5, 999).getTime())).toBe("2026/01/02 00:04:05");
});

it("午後も24時間表記で秒まで表示する", () => {
  expect(formatDateTime(new Date(2026, 11, 31, 23, 59, 59).getTime())).toBe("2026/12/31 23:59:59");
});
