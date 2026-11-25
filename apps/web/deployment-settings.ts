import { readFileSync } from "node:fs";
import { deploymentConfigSchema } from "../../scripts/deploy-config.ts";

export function readDeploymentConfig(production: boolean) {
  const path = production
    ? process.env.VEYLO_DEPLOY_CONFIG
    : new URL("./wrangler.dev.jsonc", import.meta.url);
  if (!path) throw new Error("Run bun run deploy to resolve production resources first.");
  return deploymentConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}
