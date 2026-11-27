import * as v from "valibot";
import { checkedLooseObject } from "../packages/shared/src/validation";
export const deploymentConfigSchema = checkedLooseObject({
  name: v.string(),
  vars: checkedLooseObject({
    APP_ORIGIN: v.string(),
    RP_ID: v.string(),
    TURNSTILE_SITE_KEY: v.optional(v.string()),
  }),
  d1_databases: v.array(
    checkedLooseObject({
      binding: v.string(),
      database_name: v.string(),
      database_id: v.optional(v.string()),
    }),
  ),
  r2_buckets: v.array(checkedLooseObject({ binding: v.string(), bucket_name: v.string() })),
});
export const workerRuntimeConfigSchema = v.object({
  compatibility_date: v.string(),
  compatibility_flags: v.array(v.string()),
  ratelimits: v.array(
    v.object({
      name: v.string(),
      namespace_id: v.string(),
      simple: v.object({ limit: v.pipe(v.number(), v.finite()), period: v.literal(60) }),
    }),
  ),
});
