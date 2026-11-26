import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import * as v from "valibot";
import { defineConfig } from "vite-plus";
import { deploymentConfigSchema } from "../../scripts/deploy-config";
import { prerenderHeaders, pwa } from "./pwa";
const configPath =
  process.env.VEYLO_DEPLOY_CONFIG ??
  fileURLToPath(new URL("./wrangler.dev.jsonc", import.meta.url));
export default defineConfig({
  server: { host: "localhost", port: 4317, strictPort: true },
  preview: { host: "localhost", port: 4317, strictPort: true },
  plugins: [
    cloudflare({ configPath, viteEnvironment: { name: "ssr" } }),
    tanstackStart({
      spa: {
        enabled: true,
        prerender: {
          outputPath: "/index",
          onSuccess: ({ html }) => {
            const posthogHost = process.env.VITE_POSTHOG_KEY
              ? (process.env.VITE_POSTHOG_HOST ?? "https://us.i.posthog.com")
              : process.env.VITE_POSTHOG_HOST;
            writeFileSync(
              new URL("./dist/client/_headers", import.meta.url),
              prerenderHeaders(
                html,
                v.parse(deploymentConfigSchema, Bun.JSONC.parse(readFileSync(configPath, "utf8"))).vars
                  .APP_ORIGIN,
                posthogHost,
              ),
            );
          },
        },
      },
    }),
    react({ compiler: true }),
    pwa(),
  ],
  resolve: {
    alias: [
      { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
      ...(process.env.VEYLO_PERFORMANCE === "1"
        ? [{ find: /^react-dom\/client$/u, replacement: "react-dom/profiling" }]
        : []),
    ],
  },
  build: { chunkSizeWarningLimit: 1500 },
});
