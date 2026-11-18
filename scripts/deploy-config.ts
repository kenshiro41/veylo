import { z } from "zod";
export const deploymentConfigSchema = z
  .object({
    name: z.string(),
    vars: z
      .object({
        APP_ORIGIN: z.string(),
        RP_ID: z.string(),
        TURNSTILE_SITE_KEY: z.string().optional(),
      })
      .passthrough(),
    d1_databases: z.array(
      z
        .object({
          binding: z.string(),
          database_name: z.string(),
          database_id: z.string().optional(),
        })
        .passthrough(),
    ),
    r2_buckets: z.array(z.object({ binding: z.string(), bucket_name: z.string() }).passthrough()),
  })
  .passthrough();
export const workerRuntimeConfigSchema = z.object({
  compatibility_date: z.string(),
  compatibility_flags: z.array(z.string()),
  ratelimits: z.array(
    z.object({
      name: z.string(),
      namespace_id: z.string(),
      simple: z.object({ limit: z.number(), period: z.literal(60) }),
    }),
  ),
});
