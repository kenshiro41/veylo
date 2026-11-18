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
  queues: z.object({
    producers: z.array(z.object({ binding: z.string(), queue: z.string() })),
    consumers: z.array(
      z.object({ queue: z.string(), max_batch_size: z.number(), max_batch_timeout: z.number() }),
    ),
  }),
  ratelimits: z.array(
    z.object({
      name: z.string(),
      namespace_id: z.string(),
      simple: z.object({ limit: z.number(), period: z.literal(60) }),
    }),
  ),
});
export function localQueues({
  producers,
  consumers,
}: z.infer<typeof workerRuntimeConfigSchema>["queues"]) {
  return {
    triggers: consumers.map(({ queue, max_batch_size, max_batch_timeout }) => ({
      type: "queue" as const,
      name: queue,
      maxBatchSize: max_batch_size,
      maxBatchTimeout: max_batch_timeout,
    })),
    bindings: Object.fromEntries(
      producers.map(({ binding, queue }) => [binding, { type: "queue" as const, name: queue }]),
    ),
  };
}
