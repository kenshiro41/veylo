import { bindings, defineConfig, exports, triggers } from "cf/config";
import { readDeploymentConfig } from "./deployment-settings.ts";
import { workerRuntimeConfigSchema } from "../../scripts/deploy-config.ts";

export default defineConfig(({ mode, isPreview }) => {
  if (isPreview) throw new Error("Veylo preview deployments are disabled.");
  const production = mode === "prod";
  const config = readDeploymentConfig(production);
  const runtime = workerRuntimeConfigSchema.parse(config);
  const db = config.d1_databases.find((binding) => binding.binding === "DB");
  const files = config.r2_buckets.find((binding) => binding.binding === "FILES");
  if (!db?.database_id || !files) throw new Error("Missing D1 or R2 binding.");
  const siteKey = config.vars.TURNSTILE_SITE_KEY;
  if (!siteKey) throw new Error("Missing Turnstile site key.");

  return {
    worker: {
      name: config.name,
      entrypoint: "src/server.ts",
      compatibilityDate: runtime.compatibility_date,
      compatibilityFlags: runtime.compatibility_flags,
      ...(production ? { workersDev: false, domains: [new URL(config.vars.APP_ORIGIN).hostname] } : {}),
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api", "/api/*"],
      },
      triggers: [triggers.scheduled({ schedule: "0 * * * *" })],
      observability: {
        enabled: true,
        headSamplingRate: 1,
        redactQueryString: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: production ? 0.1 : 1 },
      },
      exports: { PageRoom: exports.durableObject({ storage: "sqlite" }) },
      env: {
        APP_ORIGIN: bindings.text(config.vars.APP_ORIGIN),
        RP_ID: bindings.text(config.vars.RP_ID),
        TURNSTILE_SITE_KEY: bindings.text(siteKey),
        TURNSTILE_SECRET_KEY: production
          ? bindings.secret()
          : bindings.text("1x0000000000000000000000000000000AA"),
        DB: bindings.d1({ id: db.database_id, name: db.database_name }),
        FILES: bindings.r2({ name: files.bucket_name }),
        PAGES: bindings.durableObject({ worker: config.name, exportName: "PageRoom" }),
        RATE_LIMITER: bindings.rateLimit({ namespace: "1001", simple: { limit: 300, period: 60 } }),
        AUTH_LIMITER: bindings.rateLimit({ namespace: "1002", simple: { limit: 20, period: 60 } }),
      },
    },
  };
});
