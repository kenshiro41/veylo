import { defineConfig } from "@playwright/test";
import base, { verificationServer } from "./playwright.config";

export default defineConfig({
  ...base,
  projects: [
    {
      name: "e2e",
      testDir: "./tests/e2e",
    },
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
        "bun run db:migrate && VITE_ACCOUNT_ERASURE_REVIEW=1 bun run build && bun run preview",
      url: "http://localhost:4317",
      reuseExistingServer: false,
      timeout: 60000,
    },
  ],
});
