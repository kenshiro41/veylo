import { defineConfig, devices } from "@playwright/test";
export default defineConfig({
  testDir: "./tests/e2e",
  snapshotPathTemplate: process.env.VEYLO_VISUAL_BASELINE_DIR
    ? `${process.env.VEYLO_VISUAL_BASELINE_DIR}/{arg}{-projectName}{-snapshotSuffix}{ext}`
    : undefined,
  timeout: 60000,
  expect: { timeout: 15000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  use: {
    baseURL: "http://localhost:4317",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: process.env.VEYLO_PWA_TEST ? "bun run preview" : "bun run dev",
    url: "http://localhost:4317",
    reuseExistingServer: false,
    timeout: 60000,
  },
});
