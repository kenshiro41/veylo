import * as v from "valibot";

export const deploymentConfigSchema = v.object({
  name: v.string(),
  compatibilityDate: v.string(),
  compatibilityFlags: v.array(v.string()),
  cron: v.string(),
  workersDev: v.boolean(),
  domains: v.array(v.string()),
  assets: v.object({
    notFoundHandling: v.literal("single-page-application"),
    runWorkerFirst: v.array(v.string()),
  }),
  observability: v.object({
    enabled: v.boolean(),
    headSamplingRate: v.pipe(v.number(), v.finite()),
    redactQueryString: v.boolean(),
    logs: v.object({
      enabled: v.boolean(),
      headSamplingRate: v.pipe(v.number(), v.finite()),
      invocationLogs: v.boolean(),
    }),
    traces: v.object({
      enabled: v.boolean(),
      headSamplingRate: v.pipe(v.number(), v.finite()),
    }),
  }),
  vars: v.looseObject({
    APP_ORIGIN: v.string(),
    RP_ID: v.string(),
    TURNSTILE_SITE_KEY: v.optional(v.string()),
    WORKSPACE_DEPARTURE_REVIEW: v.optional(v.string()),
    WORKSPACE_KEY_DISTRIBUTION: v.optional(v.string()),
    RECOVERY_MANAGEMENT: v.optional(v.string()),
    ACCOUNT_ERASURE: v.optional(v.string()),
  }),
  databases: v.array(
    v.object({
      binding: v.string(),
      name: v.string(),
      id: v.optional(v.string()),
    }),
  ),
  buckets: v.array(
    v.object({
      binding: v.string(),
      name: v.string(),
    }),
  ),
  rateLimits: v.array(
    v.object({
      name: v.string(),
      namespace: v.string(),
      simple: v.object({
        limit: v.pipe(v.number(), v.finite()),
        period: v.literal(60),
      }),
    }),
  ),
});

export type DeploymentConfig = v.InferOutput<typeof deploymentConfigSchema>;
