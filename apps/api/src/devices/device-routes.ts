import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { idSchema } from "@veylo/shared";
import { type AppEnv, accounts, currentSession, recent } from "../context";
import { handleApprove } from "./device-approval";
import {
  approvalOptions,
  registerApproval,
  cancelApproval,
  readApproval,
  readApprovalReceipt,
} from "./device-approval-requests";
import { grantOptions, claimGrant, selfGrant } from "./device-grant-routes";
import { connectDeviceNotifications, deviceNotificationContext } from "./device-notification";
import {
  recoverOptions,
  recoverVerify,
  recoveryKeyOptions,
  recoveryKeyVerify,
} from "./device-recovery";
import { notifyDeviceRoom } from "./device-room";

export const deviceRoutes = new Hono<AppEnv>();

deviceRoutes.get("/api/devices", async (c) =>
  c.json(await accounts(c).listDevices(currentSession(c).userId)),
);

deviceRoutes.get("/api/devices/socket", connectDeviceNotifications);

deviceRoutes.post("/api/devices/approval/options", approvalOptions);
deviceRoutes.post("/api/devices/approval/register", registerApproval);
deviceRoutes.post("/api/devices/approval/cancel", cancelApproval);
deviceRoutes.get("/api/devices/approval/:requestId", readApproval);
deviceRoutes.get("/api/devices/approval/:requestId/receipt", readApprovalReceipt);

deviceRoutes.post("/api/devices/grant/options", grantOptions);
deviceRoutes.post("/api/devices/grant/claim", claimGrant);
deviceRoutes.post("/api/devices/grant/self", selfGrant);

deviceRoutes.post("/api/devices/recover/options", recoverOptions);
deviceRoutes.post("/api/devices/recover/verify", recoverVerify);
deviceRoutes.post("/api/account/recovery-key/options", recoveryKeyOptions);
deviceRoutes.post("/api/account/recovery-key/verify", recoveryKeyVerify);

deviceRoutes.post("/api/devices/:id/:action", async (c) => {
  recent(c);
  const id = v.parse(idSchema, c.req.param("id"));
  const action = v.parse(v.picklist(["approve", "reject", "revoke"]), c.req.param("action"));
  const userId = currentSession(c).userId;
  if (action === "approve") return handleApprove(c, id);
  if (action === "reject") {
    if (!(await accounts(c, true).rejectDevice(userId, id))) throw new HTTPException(404);
    c.executionCtx.waitUntil(
      notifyDeviceRoom(
        c.env,
        { userId, event: "rejected", targetDeviceId: id },
        deviceNotificationContext(c),
      ),
    );
    return c.json({ ok: true });
  }
  const compromise = v.parse(v.optional(v.literal("1")), c.req.query("compromise"));
  if (compromise && c.env.RECOVERY_MANAGEMENT !== "review") throw new HTTPException(404);
  if (!(await accounts(c, true).changeDevice(userId, id, "revoke", !!compromise))) {
    throw new HTTPException(404);
  }
  c.executionCtx.waitUntil(
    notifyDeviceRoom(
      c.env,
      { userId, event: "revoked", targetDeviceId: id },
      deviceNotificationContext(c),
    ),
  );
  return c.json({ ok: true });
});
