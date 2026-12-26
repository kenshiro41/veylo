import { inArray, and, sql } from "drizzle-orm";
import { type DrizzleD1Database } from "drizzle-orm/d1";
import { writeBudgets } from "./schema";

const currentHour = sql`unixepoch() / 3600`;

export function writeCost(kind: "event" | "file", actorId: string, vaultId: string, bytes: number) {
  return {
    actor: `${kind}:actor:${actorId}`,
    vault: `${kind}:vault:${vaultId}`,
    capacity: (kind === "event" ? 64 : 128) * 1024 * 1024,
    cost: Math.max(8192, bytes),
  };
}

// Avoid uploading an object that is already over budget. Concurrent uploads
// can still race, so only the registration batch makes the final decision.
export async function checkUpload(db: DrizzleD1Database, input: ReturnType<typeof writeCost>) {
  const row = await db
    .select({ used: writeBudgets.used })
    .from(writeBudgets)
    .where(
      and(
        inArray(writeBudgets.scope, [input.actor, input.vault]),
        sql`${writeBudgets.window} = ${currentHour} and ${writeBudgets.used} + ${input.cost} > ${writeBudgets.capacity}`,
      ),
    )
    .get();
  if (row) throw new Error("WRITE_BUDGET_EXCEEDED");
}

// Must immediately follow the conditional insert in the same D1 batch. A failed
// CHECK rolls back both scopes and the insert, including its RETURNING result.
export function chargeWrite<T extends Record<string, unknown>>(
  db: DrizzleD1Database<T>,
  { actor, vault, capacity, cost }: ReturnType<typeof writeCost>,
) {
  return db
    .insert(writeBudgets)
    .select(sql`
    select scope, ${currentHour}, ${cost}, capacity
    from (select ${actor} as scope, ${capacity} as capacity
          union all select ${vault}, ${capacity * 2})
    where changes() = 1`)
    .onConflictDoUpdate({
      target: writeBudgets.scope,
      set: {
        window: sql`excluded.window`,
        capacity: sql`excluded.capacity`,
        used: sql`excluded.used + case when write_budgets.window = excluded.window then write_budgets.used else 0 end`,
      },
    });
}

export function handleBudgetError(error: unknown): never {
  if (
    error instanceof Error &&
    error.message.includes("CHECK constraint failed: write_budget_exceeded")
  ) {
    throw new Error("WRITE_BUDGET_EXCEEDED");
  }
  throw error;
}
