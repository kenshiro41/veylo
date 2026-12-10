import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { syncWorkspaceSchema } from "@veylo/shared/requests";
import { type Ctx, accounts } from "../context";
import { upgradeRoomSocket } from "../room-bridge";
import { roomName, scopeRoom } from "./page-room-protocol";

export function upgradeSocket(c: Ctx, pageId: string) {
  return upgradeRoomSocket(c, async (session) => {
    const workspaceId = v.parse(syncWorkspaceSchema, c.req.query("workspace"));
    if (workspaceId && pageId !== scopeRoom) {
      throw new HTTPException(409, { message: "CLIENT_UPDATE_REQUIRED" });
    }
    if (workspaceId) {
      const vault = await accounts(c).vault(session.userId, workspaceId);
      if (!vault || vault.deleted || vault.kind !== "workspace") throw new HTTPException(404);
    }
    return {
      room: roomName({ userId: session.userId, workspaceId, pageId }),
      path: `/${pageId}`,
      headers: {
        ...(workspaceId ? { "X-Veylo-Workspace": workspaceId } : {}),
        "X-Veylo-Notify": c.req.query("notify") ?? "",
        "X-Veylo-Workspace-Membership": c.req.query("membership") === "1" ? "1" : "",
      },
    };
  });
}
