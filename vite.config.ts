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

const perFile = (statements: number, branches: number, functions: number, lines: number) => ({
  perFile: true,
  statements,
  branches,
  functions,
  lines,
});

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
const browsers =
  process.env.VEYLO_PQ_BROWSERS === "1"
    ? (["chromium", "webkit", "firefox"] as const)
    : (["chromium"] as const);
const createBrowserRuntimeConfig = () => ({
  enabled: true,
  headless: true,
  provider: playwright(),
  instances: browsers.map((browser) => ({ browser, viewport: { width: 1280, height: 900 } })),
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
        "apps/api/src/http/*.ts": perFile(100, 100, 100, 100),
        "apps/api/src/account/{key-update,recovery-change}.ts": perFile(95, 95, 100, 95),
        "apps/api/src/auth/*.ts": perFile(94, 85, 100, 100),
        "apps/api/src/auth/{auth-rate-limit,auth-registration-history,device-cookie,passkey-credential}.ts":
          perFile(100, 100, 100, 100),
        "apps/api/src/devices/*.ts": perFile(80, 75, 85, 85),
        "apps/api/src/devices/{device-grant-routes,device-name,device-notification,device-routes}.ts":
          perFile(100, 100, 100, 100),
        "apps/api/src/devices/{device-proof,device-approval-requests}.ts": perFile(95, 85, 100, 95),
        "apps/api/src/workspaces/*.ts": perFile(90, 85, 100, 95),
        "apps/api/src/workspaces/{workspace-sharing,workspace-profile}.ts": perFile(
          100,
          100,
          100,
          100,
        ),
        "apps/api/src/sync/page-room*.ts": perFile(80, 80, 85, 80),
        "apps/api/src/sync/page-room-{broadcast,mutation}.ts": perFile(90, 80, 100, 100),
        "packages/crypto/src/*.ts": perFile(85, 78, 100, 90),
        "packages/crypto/src/{items,share}.ts": perFile(100, 100, 100, 100),
        "packages/crypto/src/{device-approval,grant-key,vault-helpers,vault-history,workspace-admission}.ts":
          perFile(95, 90, 100, 95),
        "packages/crypto/src/workspace-transitions.ts": perFile(93, 97, 100, 92),
        "apps/web/src/application/account/**/*.{ts,tsx}": perFile(70, 60, 75, 68),
        "apps/web/src/application/attachments/**/*.{ts,tsx}": perFile(80, 70, 80, 80),
        "apps/web/src/application/pages/**/*.{ts,tsx}": perFile(85, 58, 84, 85),
        "apps/web/src/application/sync/**/*.{ts,tsx}": perFile(70, 65, 75, 75),
        "apps/web/src/application/workspaces/**/*.{ts,tsx}": perFile(65, 60, 60, 65),
        "apps/web/src/application/account/vault-account-{auth,keys,session,backup}.client.ts":
          perFile(90, 80, 85, 90),
        "apps/web/src/application/attachments/attachment-validation.client.ts": perFile(
          100,
          95,
          100,
          100,
        ),
        "apps/web/src/application/pages/page-{crdt,hierarchy,search}.client.ts": perFile(
          95,
          90,
          95,
          95,
        ),
        "apps/web/src/application/pages/page-save.client.ts": perFile(94, 89, 95, 95),
        "apps/web/src/application/sync/vault-sync*.client.ts": perFile(89, 79, 80, 93),
        "apps/web/src/application/workspaces/workspace-{checkpoint-chain,trust,rotation-roster}.client.ts":
          perFile(85, 84, 90, 85),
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
          setupFiles: ["./packages/storage/src/dexie-test-setup.fixture.ts"],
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
          setupFiles: ["./packages/storage/src/dexie-test-setup.fixture.ts"],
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
