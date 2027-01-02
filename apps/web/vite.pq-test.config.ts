import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Plugin } from "vite";
import { defineConfig } from "vite-plus";
import baseConfig from "./vite.config";

const pqDevModules = new Set(
  [
    fileURLToPath(new URL("../../packages/shared/src/device-auth.ts", import.meta.url)),
    fileURLToPath(new URL("../../packages/crypto/src/grant-key.ts", import.meta.url)),
  ].map((path) => resolve(path)),
);
const pqTestOutput = ".cloudflare/pq-test/output";

function pqReviewDevTransform(): Plugin {
  return {
    name: "veylo-pq-review-dev-transform",
    enforce: "pre",
    transform(code, id) {
      const path = id.split("?", 1)[0];
      if (!path || !pqDevModules.has(resolve(path))) return null;
      if (!code.includes("import.meta.env.DEV")) return null;
      return { code: code.replaceAll("import.meta.env.DEV", "true"), map: null };
    },
  };
}

function isolatePqTestOutput(): Plugin {
  return {
    name: "veylo-pq-test-isolate-output",
    apply: "build",
    enforce: "post",
    buildApp: {
      order: "post",
      async handler(builder) {
        const root = builder.config.root;
        const source = resolve(root, ".cloudflare/output");
        if (!existsSync(source)) return;
        const target = resolve(root, pqTestOutput);
        rmSync(target, { recursive: true, force: true });
        mkdirSync(dirname(target), { recursive: true });
        renameSync(source, target);
        builder.config.logger.info(`PQ test build isolated at apps/web/${pqTestOutput}`);
      },
    },
  };
}

export default defineConfig((environment) => {
  if (environment.mode === "prod" || process.env.VEYLO_DEPLOY_CONFIG) {
    throw new Error("vite.pq-test.config.ts rejects production build configuration.");
  }
  const internalPrerender =
    environment.command === "serve" && process.env.TSS_PRERENDERING === "true";
  if (!internalPrerender && (environment.command !== "build" || environment.mode !== "pq-review")) {
    throw new Error(
      "vite.pq-test.config.ts is only for local `vp build --config vite.pq-test.config.ts --mode pq-review`.",
    );
  }
  const base = baseConfig(environment);
  return {
    ...base,
    plugins: [pqReviewDevTransform(), ...(base.plugins ?? []), isolatePqTestOutput()],
  };
});
