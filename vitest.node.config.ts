import { defineConfig } from "vite-plus";

export const nodeTestFiles = [
  "apps/api/src/device-name.test.ts",
  "apps/api/src/log-failure.test.ts",
  "packages/core/src/core.test.ts",
  "packages/shared/src/shared.test.ts",
];

export default defineConfig({
  test: {
    name: "node",
    environment: "node",
    include: nodeTestFiles,
    testTimeout: 30000,
  },
});
