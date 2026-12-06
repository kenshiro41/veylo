import { HTTPException } from "hono/http-exception";
import { type D1AccountRepository } from "@veylo/db";
import { requireValue, type WorkspaceAccess } from "@veylo/shared";
import { currentSession, type Ctx, accounts } from "../context";

export async function requireWorkspaceOwner(c: Ctx, id: string) {
  const userId = currentSession(c).userId;
  const vault = await accounts(c).vault(userId, id);
  if (vault?.kind !== "workspace" || vault.userId !== userId || vault.deleted) {
    throw new HTTPException(403);
  }
  return userId;
}

export async function validAccess(
  db: D1AccountRepository,
  userId: string,
  access: WorkspaceAccess,
) {
  const account = await db.account(userId);
  const vault = requireValue(account).bundle.vaults.find(
    (entry) => entry.id === access.vaultId && entry.kind === "notes",
  );
  if (!vault || ![vault, ...vault.previous].some((key) => key.keyVersion === access.keyVersion)) {
    throw new HTTPException(400, { message: "INVALID_WORKSPACE_KEY" });
  }
}
