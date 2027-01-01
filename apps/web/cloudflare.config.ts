import { bindings, defineConfig, exports, triggers } from "cf/config";
import { readDeploymentConfig } from "./deployment-settings.ts";

export default defineConfig({
  worker: ({ mode, isPreview }) => {
    if (isPreview) throw new Error("Veylo preview deployments are disabled.");
    const production = mode === "prod" || Boolean(process.env.VEYLO_DEPLOY_CONFIG);
    const config = readDeploymentConfig(production);
    const db = config.databases.find((binding) => binding.binding === "DB");
    const files = config.buckets.find((binding) => binding.binding === "FILES");
    const erasureLedger = config.buckets.find((binding) => binding.binding === "ERASURE_LEDGER");
    if (!db?.id || !files) throw new Error("Missing D1 or R2 binding.");
    const siteKey = config.vars.TURNSTILE_SITE_KEY;
    if (!siteKey) throw new Error("Missing Turnstile site key.");

    return {
      name: config.name,
      entrypoint: "src/server.ts",
      compatibilityDate: config.compatibilityDate,
      compatibilityFlags: config.compatibilityFlags,
      workersDev: config.workersDev,
      domains: config.domains,
      assets: config.assets,
      triggers: [triggers.scheduled({ schedule: config.cron })],
      observability: config.observability,
      exports: {
        CryptoRollout: exports.durableObject({ storage: "sqlite" }),
        PageRoom: exports.durableObject({ storage: "sqlite" }),
      },
      env: {
        APP_ORIGIN: bindings.text(config.vars.APP_ORIGIN),
        RP_ID: bindings.text(config.vars.RP_ID),
        TURNSTILE_SITE_KEY: bindings.text(siteKey),
        TURNSTILE_SECRET_KEY: production
          ? bindings.secret()
          : bindings.text("1x0000000000000000000000000000000AA"),
        ...(config.vars.WORKSPACE_DEPARTURE_REVIEW
          ? { WORKSPACE_DEPARTURE_REVIEW: bindings.text(config.vars.WORKSPACE_DEPARTURE_REVIEW) }
          : {}),
        ...(config.vars.WORKSPACE_KEY_DISTRIBUTION
          ? { WORKSPACE_KEY_DISTRIBUTION: bindings.text(config.vars.WORKSPACE_KEY_DISTRIBUTION) }
          : {}),
        ...(config.vars.RECOVERY_MANAGEMENT
          ? { RECOVERY_MANAGEMENT: bindings.text(config.vars.RECOVERY_MANAGEMENT) }
          : {}),
        ...(config.vars.ACCOUNT_ERASURE
          ? { ACCOUNT_ERASURE: bindings.text(config.vars.ACCOUNT_ERASURE) }
          : {}),
        DB: bindings.d1({ id: db.id, name: db.name }),
        ...(erasureLedger ? { ERASURE_LEDGER: bindings.r2({ name: erasureLedger.name }) } : {}),
        FILES: bindings.r2({ name: files.name }),
        CRYPTO_ROLLOUT: bindings.durableObject({
          worker: config.name,
          exportName: "CryptoRollout",
        }),
        PAGES: bindings.durableObject({ worker: config.name, exportName: "PageRoom" }),
        ...Object.fromEntries(
          config.rateLimits.map(({ name, namespace, simple }) => [
            name,
            bindings.rateLimit({ namespace, simple }),
          ]),
        ),
      },
    };
  },
});
