import { defineConfig } from "@mizchi/mutator";

const ci = process.env.CI === "true";

export default defineConfig({
  runner: "vitest",
  vitestConfig: "vite.config.ts",
  // Bound both the instrumented baseline and concurrent mutant sessions on CI.
  concurrency: ci ? 2 : 4,
  ...(ci ? { maxWorkers: 2 } : {}),
  typecheck: false,
  failOnSurvived: true,
  plugins: ["./scripts/mutator/plugin.ts"],
  include: ["packages/*/src/**/*.ts", "apps/*/src/**/*.{ts,tsx}"],
  exclude: [
    "**/*.test.*",
    "**/*.spec.*",
    "**/*.fixture.*",
    "**/*-mock.ts",
    "**/*-mocks.ts",
    "apps/web/src/routeTree.gen.ts",
  ],
  reporters: ["text", "json"],
  reportDir: ".mutator/report",
});
