import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import oxlintConfig from "./.oxlintrc.json";
import { mutatorBrowserSetupPlugin } from "./scripts/mutator/browser-setup-plugin";

const webAlias = fileURLToPath(new URL("./apps/web/src", import.meta.url));

export default defineConfig({
  fmt: {
    printWidth: 100,
    ignorePatterns: oxlintConfig.ignorePatterns,
    sortImports: {
      internalPattern: ["@veylo/", "@/"],
      newlinesBetween: false,
      partitionByComment: true,
      sortSideEffects: false,
    },
  },
  resolve: { alias: { "@": webAlias } },
  server: { preTransformRequests: false },
  optimizeDeps: {
    entries: ["apps/web/src/ui/**/*.tsx"],
    exclude: ["@tanstack/react-start/server-entry"],
    include: ["fast-check"],
  },
  test: {
    testTimeout: 30000,
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts", "apps/*/src/**/*.{ts,tsx}", "apps/web/pwa.ts"],
      exclude: [
        "**/*.test.ts",
        "**/*.fixture.ts",
        "**/*-mock.ts",
        "**/*-mocks.ts",
        "apps/web/src/routeTree.gen.ts",
      ],
      reporter: ["text", "json", "json-summary", "html"],
      thresholds: {
        statements: 86,
        branches: 84,
        functions: 77,
        lines: 87,
        "packages/{api-client,auth,core,shared,storage,sync}/src/index.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
        "apps/api/src/{index,context,account/account-routes,account/key-update-validation,auth/auth-routes,auth/auth-assertion,auth/auth-session,auth/login-device,auth/session-middleware,auth/turnstile,sync/sync-routes,sync/attachment-routes,sync/sync-notification,sync/sync-socket,workspaces/workspaces-routes,workspaces/workspace-access,workspaces/workspace-notification,observability/log-failure}.ts":
          { statements: 100, branches: 100, functions: 100, lines: 100 },
        "packages/crypto/src/{index,primitives,workspaces}.ts": {
          statements: 100,
          branches: 98,
          functions: 100,
          lines: 100,
        },
        "packages/db/src/**/*.ts": { statements: 100, branches: 95, functions: 100, lines: 100 },
      },
    },
    projects: [
      {
        test: {
          name: "logic",
          environment: "node",
          testTimeout: 30000,
          include: [
            "packages/{auth,core,shared}/src/**/*.test.ts",
            "apps/api/src/devices/device-name.test.ts",
            "scripts/css-modules.test.ts",
          ],
        },
      },
      {
        resolve: { alias: { "@": webAlias } },
        test: {
          name: "node",
          environment: "node",
          testTimeout: 30000,
          include: [
            "apps/api/src/**/*.test.ts",
            "apps/web/src/server.test.ts",
            "scripts/css-modules-build.test.ts",
            "packages/api-client/src/api-v1.test.ts",
            "packages/db/src/**/*.test.ts",
          ],
          exclude: ["apps/api/src/devices/device-name.test.ts"],
        },
      },
      {
        resolve: { alias: { "@": webAlias } },
        plugins: [mutatorBrowserSetupPlugin()],
        server: { preTransformRequests: false },
        optimizeDeps: {
          entries: ["apps/web/src/ui/**/*.tsx"],
          exclude: ["@tanstack/react-start/server-entry"],
          include: ["fast-check"],
        },
        test: {
          name: "browser",
          testTimeout: 30000,
          include: [
            "apps/web/src/{application,ui}/**/*.test.ts",
            "packages/api-client/src/api-client.test.ts",
            "packages/{crypto,storage,sync}/src/**/*.test.ts",
            "tests/**/*.test.ts",
          ],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium", viewport: { width: 1280, height: 900 } }],
          },
        },
      },
    ],
  },
});
