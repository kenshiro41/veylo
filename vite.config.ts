import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import oxlintConfig from "./.oxlintrc.json";
import { mutatorBrowserSetupPlugin } from "./scripts/mutator/browser-setup-plugin";
import {
  browserIncludes,
  browserNonIsolated,
  nodeIncludes,
  nodeNonIsolated,
  nodeTestPatterns,
} from "./scripts/vitest-projects";

const webAlias = fileURLToPath(new URL("./apps/web/src", import.meta.url));
// Mutator setup collects coverage per file and cannot share cached modules.
const mutationIsolation = process.env.VEYLO_MUTATION_ISOLATE === "1";
const createBrowserProjectConfig = () => ({
  resolve: { alias: { "@": webAlias } },
  plugins: [mutatorBrowserSetupPlugin()],
  server: { preTransformRequests: false },
  optimizeDeps: {
    entries: [
      "apps/web/src/ui/**/*.tsx",
      "apps/web/src/application/notion-import/markdown-vault.ts",
    ],
    exclude: ["@tanstack/react-start/server-entry"],
    include: ["fast-check"],
  },
});
const createBrowserRuntimeConfig = () => ({
  enabled: true,
  headless: true,
  provider: playwright(),
  instances: [{ browser: "chromium" as const, viewport: { width: 1280, height: 900 } }],
});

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
    entries: [
      "apps/web/src/ui/**/*.tsx",
      "apps/web/src/application/notion-import/markdown-vault.ts",
    ],
    exclude: ["@tanstack/react-start/server-entry"],
    include: ["fast-check"],
  },
  test: {
    maxWorkers: Math.min(12, availableParallelism()),
    testTimeout: 30000,
    coverage: {
      provider: "v8",
      include: [
        "packages/*/src/**/*.ts",
        "apps/*/src/**/*.{ts,tsx}",
        "apps/web/pwa.ts",
        "apps/web/pwa-sw.ts",
        "apps/web/sw/*.js",
      ],
      exclude: [
        "**/*.test.{ts,tsx}",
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
        resolve: { alias: { "@": webAlias } },
        test: {
          name: "node",
          environment: "node",
          pool: "threads",
          isolate: mutationIsolation,
          testTimeout: 30000,
          include: nodeNonIsolated,
        },
      },
      {
        resolve: { alias: { "@": webAlias } },
        test: {
          name: "node-isolated",
          environment: "node",
          pool: "threads",
          isolate: true,
          testTimeout: 30000,
          include: nodeIncludes,
          exclude: nodeNonIsolated,
        },
      },
      {
        ...createBrowserProjectConfig(),
        test: {
          name: "browser-packages",
          isolate: mutationIsolation,
          testTimeout: 30000,
          include: browserNonIsolated,
          browser: createBrowserRuntimeConfig(),
        },
      },
      {
        ...createBrowserProjectConfig(),
        test: {
          name: "browser",
          isolate: true,
          testTimeout: 30000,
          include: browserIncludes,
          exclude: [...nodeTestPatterns, ...browserNonIsolated],
          browser: createBrowserRuntimeConfig(),
        },
      },
    ],
  },
});
