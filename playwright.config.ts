import { defineConfig, devices } from "@playwright/test";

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
    { name: "accessibility", testDir: "./tests/accessibility" },
  ],
  webServer: {
    command:
      process.env.MODE === "pq-review" && process.env.DEV === "true"
        ? "bun run db:migrate && bun run dev --mode pq-review"
        : "bun run db:migrate && bun run dev",
    url: "http://localhost:4317",
    reuseExistingServer: false,
    timeout: 60000,
  },
});
