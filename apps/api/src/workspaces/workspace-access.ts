import { HTTPException } from "hono/http-exception";
import { requireValue, type WorkspaceAccess } from "@veylo/shared";
import { currentSession, type Ctx, accounts } from "../context";

export async function requireWorkspaceOwner(c: Ctx, id: string) {
  const userId = currentSession(c).userId;
  const vault = await accounts(c).vault(userId, id);
  if (vault?.kind !== "workspace" || vault.userId !== userId || vault.deleted)
    throw new HTTPException(403);
  return userId;
}

export async function validAccess(c: Ctx, access: WorkspaceAccess) {
  const account = await accounts(c).account(currentSession(c).userId);
  const vault = requireValue(account).bundle.vaults.find(
    (entry) => entry.id === access.vaultId && entry.kind === "notes",
  );
  if (!vault || ![vault, ...vault.previous].some((key) => key.keyVersion === access.keyVersion))
    throw new HTTPException(400, { message: "INVALID_WORKSPACE_KEY" });
}
