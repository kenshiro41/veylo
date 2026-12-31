import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import * as v from "valibot";
import { defineConfig } from "vite-plus";
import { deploymentConfigSchema } from "../../scripts/deploy-config";
import { cssModulesConfig } from "./css-modules";
import { prerenderHeaders, renderServiceWorker, stampShellHtml, writeShellAsset } from "./pwa";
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
            const clientDir = fileURLToPath(new URL("./dist/client", import.meta.url));
            const posthogHost = process.env.VITE_POSTHOG_KEY
              ? (process.env.VITE_POSTHOG_HOST ?? "https://us.i.posthog.com")
              : process.env.VITE_POSTHOG_HOST;
            const { html: stampedHtml, generation } = stampShellHtml(clientDir, html);
            writeFileSync(join(clientDir, "index.html"), stampedHtml);
            writeShellAsset(clientDir, stampedHtml, generation);
            writeFileSync(
              join(clientDir, "_headers"),
              prerenderHeaders(
                stampedHtml,
                v.parse(deploymentConfigSchema, Bun.JSONC.parse(readFileSync(configPath, "utf8")))
                  .vars.APP_ORIGIN,
                posthogHost,
              ),
            );
            writeFileSync(join(clientDir, "sw.js"), renderServiceWorker(clientDir, stampedHtml));
          },
        },
      },
    }),
    react({ compiler: true }),
  ],
  resolve: {
    alias: [
      { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
      ...(process.env.VEYLO_PERFORMANCE === "1"
        ? [{ find: /^react-dom\/client$/u, replacement: "react-dom/profiling" }]
        : []),
    ],
  },
  css: cssModulesConfig(
    fileURLToPath(new URL(".", import.meta.url)),
    process.env.NODE_ENV === "production",
    process.env.VEYLO_CSS_MODULES_AUDIT,
  ),
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // Bound precache requests without pulling the editor or history into the shell.
            {
              name: "react-runtime",
              test: /\/node_modules\/(?:react|react-dom|use-sync-external-store|@tanstack\/(?:react-store|store))\//u,
            },
            {
              name: "shell-ui",
              test: /\/ui\/(?:(?:brand|primitives\/(?:icon|(?:notice|disclosure|button|field)\.client))\.tsx|(?:brand|loading|settings\/settings|primitives\/(?:button|field|icon-button|member-avatar|surface|tooltip))\.module\.css)$/u,
            },
          ],
        },
      },
    },
    chunkSizeWarningLimit: 1500,
    cssMinify: "lightningcss",
  },
});
