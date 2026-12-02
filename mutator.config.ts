import { defineConfig } from "@mizchi/mutator";

export default defineConfig({
  runner: "vitest",
  vitestConfig: "vite.config.ts",
  concurrency: 4,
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
