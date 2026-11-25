import { readFileSync } from "node:fs";
import { deploymentConfigSchema } from "../../scripts/deploy-config.ts";

export const localDatabaseId = "00000000-0000-0000-0000-000000000001";
export const migrationsDirectory = "../../packages/db/migrations";

export function deploymentSettings(production: boolean) {
  return deploymentConfigSchema.parse({
    name: production ? "veylo" : "veylo-dev",
    compatibilityDate: "2026-11-10",
    compatibilityFlags: ["nodejs_compat"],
    cron: "0 * * * *",
    workersDev: !production,
    domains: production ? ["veylo.ken41.com"] : [],
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api", "/api/*"],
    },
    observability: {
      enabled: true,
      headSamplingRate: 1,
      redactQueryString: true,
      logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
      traces: { enabled: true, headSamplingRate: production ? 0.1 : 1 },
    },
    vars: production
      ? { APP_ORIGIN: "https://veylo.ken41.com", RP_ID: "veylo.ken41.com" }
      : {
          APP_ORIGIN: "http://localhost:4317",
          RP_ID: "localhost",
          TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
        },
    databases: [
      {
        binding: "DB",
        name: production ? "veylo-db" : "veylo-db-dev",
        id: production ? undefined : localDatabaseId,
      },
    ],
    buckets: [{ binding: "FILES", name: production ? "veylo-files" : "veylo-files-dev" }],
    rateLimits: [
      { name: "RATE_LIMITER", namespace: "1001", simple: { limit: 300, period: 60 } },
      { name: "AUTH_LIMITER", namespace: "1002", simple: { limit: 20, period: 60 } },
    ],
  });
}

export function readDeploymentConfig(production: boolean) {
  if (!production) return deploymentSettings(false);
  const path = process.env.VEYLO_DEPLOY_CONFIG;
  if (!path) throw new Error("Run bun run deploy to resolve production resources first.");
  return deploymentConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}
