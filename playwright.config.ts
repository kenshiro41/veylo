import { defineConfig, devices } from "@playwright/test";

export const verificationServer = {
  command: "bun run dev:verification",
  url: "http://127.0.0.1:4318",
  reuseExistingServer: false,
};

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.spec.ts",
  timeout: 60000,
  expect: { timeout: 15000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  use: {
    ...devices["Desktop Chrome"],
    baseURL: "http://localhost:4317",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
  },
  projects: [
    { name: "e2e", testDir: "./tests/e2e" },
    {
      name: "e2e-webkit",
      testDir: "./tests/e2e",
      testMatch: ["**/mobile-viewport-safe-area.spec.ts", "**/editor-cross-browser.spec.ts"],
      use: { browserName: "webkit" },
    },
    {
      name: "e2e-firefox",
      testDir: "./tests/e2e",
      testMatch: "**/editor-cross-browser.spec.ts",
      use: { browserName: "firefox" },
    },
    { name: "accessibility", testDir: "./tests/accessibility" },
  ],
  webServer: [
    verificationServer,
    {
      command:
        process.env.MODE === "pq-review" && process.env.DEV === "true"
          ? "bun run db:migrate && bun run dev --mode pq-review"
          : "bun run db:migrate && bun run dev",
      url: "http://localhost:4317",
      reuseExistingServer: false,
      timeout: 60000,
    },
  ],
});
