import { defineConfig, devices } from "@playwright/test";
export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 60000,
  expect: { timeout: 15000 },
  workers: 1,
  use: {
    baseURL: "http://localhost:4317",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: process.env.VEYLO_PWA_TEST ? "bun run preview" : "bun run dev",
    url: "http://localhost:4317",
    reuseExistingServer: !process.env.CI && !process.env.VEYLO_PWA_TEST,
    timeout: 60000,
  },
});
