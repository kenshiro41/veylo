import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { writeFileSync } from "node:fs";
import { defineConfig } from "vite-plus";
import { readDeploymentConfig } from "./deployment-settings";
import { prerenderHeaders, pwa } from "./pwa";
export default defineConfig(({ mode }) => ({
  server: { host: "localhost", port: 4317, strictPort: true },
  preview: { host: "localhost", port: 4317, strictPort: true },
  plugins: [
    cloudflare(),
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
                readDeploymentConfig(mode === "prod" || mode === "production").vars.APP_ORIGIN,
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
  ...(process.env.VEYLO_PERFORMANCE === "1"
    ? { resolve: { alias: [{ find: /^react-dom\/client$/u, replacement: "react-dom/profiling" }] } }
    : {}),
  build: { chunkSizeWarningLimit: 1500 },
}));
