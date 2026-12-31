import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "veylo-verification",
    entrypoint: "worker.ts",
    compatibilityDate: "2026-11-10",
    workersDev: false,
    previewUrls: false,
    domains: ["verify-veylo.ken41.com"],
    env: {
      APP_ORIGIN: bindings.text("https://veylo.ken41.com"),
    },
  },
});
