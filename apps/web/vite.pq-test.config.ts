import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vite-plus";
import baseConfig from "./vite.config";

const pqTestOutput = ".cloudflare/pq-test/output";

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
    plugins: [...(base.plugins ?? []), isolatePqTestOutput()],
  };
});
