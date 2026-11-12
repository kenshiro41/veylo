import { defineConfig } from "vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { readFileSync, writeFileSync } from "node:fs";
import { pwa, prerenderHeaders } from "./pwa";
export default defineConfig({
  server: { host: "127.0.0.1", port: 4317, strictPort: true },
  preview: { host: "127.0.0.1", port: 4317, strictPort: true },
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tanstackStart({
      spa: {
        enabled: true,
        prerender: {
          outputPath: "/index",
          onSuccess: ({ html }) => {
            writeFileSync(
              new URL("./dist/client/_headers", import.meta.url),
              prerenderHeaders(
                html,
                (
                  Bun.JSONC.parse(
                    readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8"),
                  ) as { vars: { APP_ORIGIN: string } }
                ).vars.APP_ORIGIN,
              ),
            );
          },
        },
      },
    }),
    react(),
    pwa(),
  ],
  build: { chunkSizeWarningLimit: 1500 },
});
