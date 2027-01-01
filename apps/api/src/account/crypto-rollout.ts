import { HTTPException } from "hono/http-exception";
import { PQ_REVIEW } from "@veylo/shared";
import type { Env } from "../context";

// The first deployment of this class creates a Workers rollback boundary.
// No public route, account identifiers or key material cross this binding.
export class CryptoRollout {
  constructor(
    _state: unknown,
    private readonly env: Pick<Env, "APP_ORIGIN">,
  ) {}

  fetch() {
    const origin = new URL(this.env.APP_ORIGIN);
    const review = PQ_REVIEW && ["localhost", "127.0.0.1"].includes(origin.hostname);
    return new Response(null, { status: review ? 204 : 503 });
  }
}

export async function requireCryptoRollout(env: Env) {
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
