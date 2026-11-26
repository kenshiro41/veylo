import { defineConfig } from "vite-plus";

export const unitTestFiles = [
  "apps/api/src/device-name.test.ts",
  "apps/api/src/log-failure.test.ts",
  "packages/core/src/core.test.ts",
  "packages/shared/src/shared.test.ts",
];

export default defineConfig({
  test: {
    name: "unit",
    environment: "node",
    include: unitTestFiles,
    testTimeout: 30000,
  },
});
