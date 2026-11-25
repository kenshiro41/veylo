import { z } from "zod";

export const deploymentConfigSchema = z.object({
  name: z.string(),
  compatibilityDate: z.string(),
  compatibilityFlags: z.array(z.string()),
  cron: z.string(),
  workersDev: z.boolean(),
  domains: z.array(z.string()),
  assets: z.object({
    notFoundHandling: z.literal("single-page-application"),
    runWorkerFirst: z.array(z.string()),
  }),
  observability: z.object({
    enabled: z.boolean(),
    headSamplingRate: z.number(),
    redactQueryString: z.boolean(),
    logs: z.object({ enabled: z.boolean(), headSamplingRate: z.number(), invocationLogs: z.boolean() }),
    traces: z.object({ enabled: z.boolean(), headSamplingRate: z.number() }),
  }),
  vars: z.object({
    APP_ORIGIN: z.string(),
    RP_ID: z.string(),
    TURNSTILE_SITE_KEY: z.string().optional(),
  }),
  databases: z.array(z.object({ binding: z.string(), name: z.string(), id: z.string().optional() })),
  buckets: z.array(z.object({ binding: z.string(), name: z.string() })),
  rateLimits: z.array(
    z.object({
      name: z.string(),
      namespace: z.string(),
      simple: z.object({ limit: z.number(), period: z.literal(60) }),
    }),
  ),
});

export type DeploymentConfig = z.infer<typeof deploymentConfigSchema>;
