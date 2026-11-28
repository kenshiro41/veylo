import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "catalog.spec.ts",
  outputDir: "../test-results/storybook",
  use: { baseURL: "http://127.0.0.1:6006", browserName: "chromium" },
  webServer: {
    command: "bun run storybook --ci",
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    url: "http://127.0.0.1:6006",
    reuseExistingServer: false,
    timeout: 120000,
  },
});
