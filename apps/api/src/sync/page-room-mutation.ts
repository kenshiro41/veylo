import { HTTPException } from "hono/http-exception";
import { D1AccountRepository, D1ItemRepository } from "@veylo/db";
import { type Mutation } from "@veylo/shared";
import { type Env } from "../context";
import { type Connection, type RoomSocket, closeAccess } from "./page-room-protocol";

// D1 remains the durable, idempotent encrypted history, shared by HTTP and WebSocket.
type PageVault = NonNullable<
  Awaited<ReturnType<D1AccountRepository["roomMutationVault"]>>
>["vault"];
export async function pushPage(
  env: Env,
  mutation: Mutation,
  { userId, sessionId, membershipId }: Pick<Connection, "userId" | "sessionId" | "membershipId">,
  vault: PageVault | undefined,
) {
  if (!vault || vault.deleted || !["notes", "workspace"].includes(vault.kind)) {
    throw new HTTPException(404);
  }
  if (mutation.item.keyVersion !== vault.keyVersion) {
    throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
  }
  const result = await new D1ItemRepository(env.DB, sessionId, membershipId).push(
    vault.userId,
    mutation,
    userId,
  );
  return { vault, result };
}

export async function saveMutation(
  env: Env,
  socket: RoomSocket,
  connection: Connection,
  mutation: Mutation,
) {
  const access = await new D1AccountRepository(env.DB).roomMutationVault(
    connection.sessionId,
    connection.userId,
    mutation.item.vaultId,
  );
  if (
    access?.approved !== 1 ||
    (connection.workspaceId && (access.vault?.kind !== "workspace" || access.vault.deleted))
  ) {
    closeAccess(socket, connection);
    return;
  }
  if (!connection.workspaceId && access.vault?.kind === "workspace") throw new HTTPException(403);
  return (await pushPage(env, mutation, connection, access.vault)).result;
}
