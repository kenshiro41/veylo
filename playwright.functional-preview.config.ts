import { defineConfig } from "@playwright/test";
import base, { verificationServer } from "./playwright.config";

export default defineConfig({
  ...base,
  projects: [
    {
      name: "e2e",
      testDir: "./tests/e2e",
      // The editor-style fixture imports an application module from the Vite dev server.
      testIgnore: "**/editor-style*.spec.ts",
    },
    {
      name: "e2e-webkit",
      testDir: "./tests/e2e",
      testMatch: "**/mobile-viewport-safe-area.spec.ts",
      use: { browserName: "webkit" },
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
