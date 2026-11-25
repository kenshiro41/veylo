import { bindings, defineConfig, exports, triggers } from "cf/config";
import { readDeploymentConfig } from "./deployment-settings.ts";

export default defineConfig({
  worker: ({ mode, isPreview }) => {
    if (isPreview) throw new Error("Veylo preview deployments are disabled.");
    const production = mode === "prod" || mode === "production";
    const config = readDeploymentConfig(production);
    const db = config.databases.find((binding) => binding.binding === "DB");
    const files = config.buckets.find((binding) => binding.binding === "FILES");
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
      exports: { PageRoom: exports.durableObject({ storage: "sqlite" }) },
      env: {
        APP_ORIGIN: bindings.text(config.vars.APP_ORIGIN),
        RP_ID: bindings.text(config.vars.RP_ID),
        TURNSTILE_SITE_KEY: bindings.text(siteKey),
        TURNSTILE_SECRET_KEY: production
          ? bindings.secret()
          : bindings.text("1x0000000000000000000000000000000AA"),
        DB: bindings.d1({ id: db.id, name: db.name }),
        FILES: bindings.r2({ name: files.name }),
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
