import { HTTPException } from "hono/http-exception";
import { PQ_REVIEW } from "@veylo/shared";
import type { Env } from "../context";

export const PRODUCTION_CRYPTO_ROLLOUT_ENABLED = false;
const PRODUCTION_ORIGIN = "https://veylo.ken41.com";

export function isCryptoRolloutAllowed(
  appOrigin: string,
  productionEnabled = PRODUCTION_CRYPTO_ROLLOUT_ENABLED,
) {
  let origin: URL;
  try {
    origin = new URL(appOrigin);
  } catch {
    return false;
  }
  if (origin.origin !== appOrigin) return false;
  if (["localhost", "127.0.0.1"].includes(origin.hostname)) return true;
  return productionEnabled && appOrigin === PRODUCTION_ORIGIN;
}

// The first deployment of this class creates a Workers rollback boundary.
// No public route, account identifiers or key material cross this binding.
export class CryptoRollout {
  constructor(
    _state: unknown,
    private readonly env: Pick<Env, "APP_ORIGIN">,
  ) {}

  fetch() {
    const allowed = PQ_REVIEW && isCryptoRolloutAllowed(this.env.APP_ORIGIN);
    return new Response(null, { status: allowed ? 204 : 503 });
  }
}

export async function requireCryptoRollout(env: Pick<Env, "CRYPTO_ROLLOUT">) {
  const gate = env.CRYPTO_ROLLOUT;
  if (gate) {
    try {
      const response = await gate
        .get(gate.idFromName("suite-2"))
        .fetch("https://rollout.internal/");
      if (response.status === 204) return;
    } catch {
      // An unavailable admission service pauses new upgrades.
    }
  }
  throw new HTTPException(503, { message: "CRYPTO_ROLLOUT_PAUSED" });
}
