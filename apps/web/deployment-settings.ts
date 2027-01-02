import { readFileSync } from "node:fs";
import * as v from "valibot";
import { type DeploymentConfig, deploymentConfigSchema } from "../../scripts/deploy-config.ts";

const localDatabaseId = "00000000-0000-4000-8000-000000000001";
export const migrationsDirectory = "../../packages/db/migrations";
export const clientOutputRelativePath = ".cloudflare/output/v1/workers/default/assets";

export function deploymentSettings(production: boolean): DeploymentConfig {
  return v.parse(deploymentConfigSchema, {
    name: production ? "veylo" : "veylo-dev",
    compatibilityDate: "2026-11-10",
    compatibilityFlags: ["nodejs_compat"],
    cron: "0 * * * *",
    workersDev: !production,
    domains: production ? ["veylo.ken41.com"] : [],
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api", "/api/*", "/s/*"],
    },
    observability: {
      enabled: true,
      headSamplingRate: 1,
      redactQueryString: true,
      logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
      traces: { enabled: true, headSamplingRate: production ? 0.1 : 1 },
    },
    vars: production
      ? {
          APP_ORIGIN: "https://veylo.ken41.com",
          RP_ID: "veylo.ken41.com",
          WORKSPACE_KEY_DISTRIBUTION: "review",
          RECOVERY_MANAGEMENT: "review",
        }
      : {
          APP_ORIGIN: "http://localhost:4317",
          RP_ID: "localhost",
          // Cloudflare が公開している開発専用キー。本番では使用しない。
          TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
          WORKSPACE_DEPARTURE_REVIEW: "1",
          WORKSPACE_KEY_DISTRIBUTION: "review",
          RECOVERY_MANAGEMENT: "review",
          ACCOUNT_ERASURE: "review",
        },
    databases: [
      {
        binding: "DB",
        name: production ? "veylo-db" : "veylo-db-dev",
        id: production ? undefined : localDatabaseId,
      },
    ],
    buckets: production
      ? [{ binding: "FILES", name: "veylo-files" }]
      : [
          { binding: "ERASURE_LEDGER", name: "veylo-erasure-ledger-dev" },
          { binding: "FILES", name: "veylo-files-dev" },
        ],
    rateLimits: [
      { name: "RATE_LIMITER", namespace: "1001", simple: { limit: 300, period: 60 } },
      { name: "AUTH_LIMITER", namespace: "1002", simple: { limit: 20, period: 60 } },
    ],
  });
}

export function readDeploymentConfig(production: boolean): DeploymentConfig {
  if (!production) return deploymentSettings(false);
  const path = process.env.VEYLO_DEPLOY_CONFIG;
  if (!path) throw new Error("Run bun run deploy to resolve production resources first.");
  return v.parse(deploymentConfigSchema, JSON.parse(readFileSync(path, "utf8")));
}
