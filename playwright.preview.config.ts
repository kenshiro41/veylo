import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const baselineDir =
  process.env.VEYLO_VISUAL_BASELINE_DIR ?? "{testDir}/{testFileDir}/{testFileName}-snapshots";

export default defineConfig({
  ...base,
  updateSnapshots: "none",
  projects: [
    { name: "pwa", testDir: "./tests/pwa" },
    {
      name: "visual",
      testDir: "./tests/visual",
      snapshotPathTemplate: `${baselineDir}/{arg}-chromium{-snapshotSuffix}{ext}`,
    },
    { name: "production", testDir: "./tests/production" },
  ],
  webServer: {
    command: "bun run preview",
    url: "http://localhost:4317",
    reuseExistingServer: false,
    timeout: 60000,
  },
});
