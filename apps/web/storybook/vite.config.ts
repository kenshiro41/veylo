import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { cssModulesConfig } from "../css-modules";

const root = fileURLToPath(new URL("../", import.meta.url));

export default defineConfig({
  plugins: [react({ compiler: true })],
  resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
  css: cssModulesConfig(root, process.env.NODE_ENV === "production"),
});
