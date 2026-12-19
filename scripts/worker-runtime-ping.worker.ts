import { tokenHash } from "../packages/auth/src/index";
import { D1AccountRepository, eq, schema } from "../packages/db/src/index";
export { default, PageRoom } from "../apps/api/src/index";

// Expire just the probe session between the authorized account snapshot and the status reads.
const roomAccount = D1AccountRepository.prototype.roomAccount;
D1AccountRepository.prototype.roomAccount = async function (sessionId, userId, workspaceId) {
  const account = await roomAccount.call(this, sessionId, userId, workspaceId);
  if (account && sessionId === (await tokenHash("expire-during-ping"))) {
    await this["db"]
      .update(schema.sessions)
      .set({ expiresAt: 0 })
      .where(eq(schema.sessions.id, sessionId));
  }
  return account;
};
