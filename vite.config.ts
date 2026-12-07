import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import oxlintConfig from "./.oxlintrc.json";
import { mutatorBrowserSetupPlugin } from "./scripts/mutator/browser-setup-plugin";

const webAlias = fileURLToPath(new URL("./apps/web/src", import.meta.url));
const nodeTestPatterns = [
  "apps/web/src/**/*.node.test.ts",
  "packages/{crypto,storage,sync}/src/**/*.node.test.ts",
  "tests/**/*.node.test.ts",
];
const nodeIsolatedTestPatterns = [
  "apps/api/src/devices/device-room.test.ts",
  "apps/api/src/integration/**/*.test.ts",
  "apps/api/src/sync/page-room.test.ts",
  "apps/web/src/router.node.test.ts",
  "apps/web/src/server.test.ts",
];
const browserPackageTestPatterns = ["packages/{crypto,storage,sync}/src/**/*.test.ts"];
const createBrowserProjectConfig = () => ({
  resolve: { alias: { "@": webAlias } },
  plugins: [mutatorBrowserSetupPlugin()],
  server: { preTransformRequests: false },
  optimizeDeps: {
    entries: ["apps/web/src/ui/**/*.tsx"],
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
    entries: ["apps/web/src/ui/**/*.tsx"],
    exclude: ["@tanstack/react-start/server-entry"],
    include: ["fast-check"],
  },
  test: {
    maxWorkers: Math.min(12, availableParallelism()),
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
        resolve: { alias: { "@": webAlias } },
        test: {
          name: "node",
          environment: "node",
          pool: "threads",
          isolate: false,
          testTimeout: 30000,
          include: [
            "apps/api/src/**/*.test.ts",
            ...nodeTestPatterns,
            "scripts/css-modules.test.ts",
            "scripts/css-modules-build.test.ts",
            "packages/{api-client,auth,core,db,shared}/src/**/*.test.ts",
          ],
          exclude: nodeIsolatedTestPatterns,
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
          include: nodeIsolatedTestPatterns,
        },
      },
      {
        ...createBrowserProjectConfig(),
        test: {
          name: "browser-packages",
          isolate: false,
          testTimeout: 30000,
          include: browserPackageTestPatterns,
          exclude: nodeTestPatterns,
          browser: createBrowserRuntimeConfig(),
        },
      },
      {
        ...createBrowserProjectConfig(),
        test: {
          name: "browser",
          isolate: true,
          testTimeout: 30000,
          include: ["apps/web/src/{application,ui}/**/*.test.ts", "tests/**/*.test.ts"],
          exclude: nodeTestPatterns,
          browser: createBrowserRuntimeConfig(),
        },
      },
    ],
  },
});
