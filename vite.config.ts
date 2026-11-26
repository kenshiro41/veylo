import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import { configDefaults } from "vitest/config";
import oxlintConfig from "./.oxlintrc.json";
import { d1Command } from "./tests/fixtures/d1-command";
import { nodeTestFiles } from "./vitest.node.config";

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
  resolve: { alias: { "@": fileURLToPath(new URL("./apps/web/src", import.meta.url)) } },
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
        "apps/api/src/{index,context,account-routes,auth-routes,sync-routes,workspaces-routes,log-failure}.ts":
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
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: nodeTestFiles,
        },
      },
      {
        extends: true,
        test: {
          name: "browser",
          include: ["packages/**/*.test.ts", "apps/**/*.test.ts", "tests/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...nodeTestFiles],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium", viewport: { width: 1280, height: 900 } }],
            commands: { d1: d1Command },
          },
        },
      },
    ],
  },
});
