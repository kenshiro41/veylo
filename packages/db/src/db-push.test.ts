import { expect, it } from "vite-plus/test";
import { d1 } from "../../../tests/fixtures/d1";
import {
  accounts,
  items,
  mutation,
  register,
  registerFixtureHooks,
  rotation,
  workspaceJoin,
} from "./db.fixture";
import { D1AccountRepository, D1PushRepository, database, eq, schema } from "./index";

registerFixtureHooks();
const push = new D1PushRepository(d1);
const subscription = () => ({
  endpoint: "https://fcm.googleapis.com/wp/" + crypto.randomUUID(),
  p256dh: "public",
  auth: "secret",
});

function session(user: Awaited<ReturnType<typeof register>>) {
  return { id: user.sessionHash, userId: user.bundle.id, deviceId: user.deviceId };
}

async function rows(userId: string) {
  return database(d1)
    .select()
    .from(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.userId, userId));
}

it("binds the endpoint to one approved device and ignores stale delivery failures", async () => {
  const current = session(await register());
  const other = session(await register());
  const input = subscription();
  expect(await push.subscribe(current, input)).toBe(true);
  expect(await push.subscribe(other, input)).toBe(false);
  expect(await push.subscribe({ ...current, deviceId: other.deviceId }, subscription())).toBe(
    false,
  );
  expect(await push.endpoint(other)).toBeNull();
  const [original] = await push.recipients(current.userId);
  expect(await push.subscribe(current, { ...input, auth: "replacement" })).toBe(true);
  await push.expired(original);
  const renewed = await push.recipients(current.userId);
  expect(renewed).toMatchObject([{ auth: "replacement", createdAt: original.createdAt }]);
  await push.expired(renewed[0]);
  expect(await push.endpoint(current)).toBeNull();
});

it("scopes subscription removal and revocation to the target device", async () => {
  const current = session(await register());
  const userId = current.userId;
  const now = Date.now();
  const second = { id: crypto.randomUUID(), deviceId: crypto.randomUUID(), userId };
  await accounts.addDevice({
    id: second.deviceId,
    userId,
    tokenHash: crypto.randomUUID(),
    name: "other",
    status: "pending",
    createdAt: now,
    lastSeenAt: now,
  });
  await accounts.startSession({ ...second, createdAt: now, expiresAt: now + 60000, reauthAt: now });
  expect(await push.subscribe(second, subscription())).toBe(false);
  await accounts.changeDevice(userId, second.deviceId, "approve");
  await push.subscribe(current, subscription());
  await push.subscribe(second, subscription());
  expect(await push.recipients(userId)).toHaveLength(2);
  await push.unsubscribe(current);
  expect(await push.recipients(userId)).toMatchObject([{ deviceId: second.deviceId }]);
  await push.subscribe(current, subscription());
  expect(await accounts.changeDevice(userId, second.deviceId, "revoke")).toBe(true);
  expect(await rows(userId)).toMatchObject([{ deviceId: current.deviceId }]);
  await accounts.removeSessions(userId);
  expect(await rows(userId)).toStrictEqual([]);
});

it("clears push only on authorized revocation of the last live session of a device", async () => {
  const current = session(await register());
  const { userId } = current;
  const other = session(await register());
  const now = Date.now();
  const deviceId = crypto.randomUUID();
  await accounts.addDevice({
    id: deviceId,
    userId,
    tokenHash: crypto.randomUUID(),
    name: "other",
    status: "approved",
    createdAt: now,
    lastSeenAt: now,
  });
  const target = {
    id: crypto.randomUUID(),
    deviceId,
    userId,
    createdAt: now,
    expiresAt: now + 60000,
    reauthAt: now,
  };
  await accounts.startSession(target);
  await accounts.startSession({ ...target, id: crypto.randomUUID() });
  await push.subscribe(target, subscription());
  const source = new D1AccountRepository(d1, current.id, 300000);
  const [first, second] = (await source.listSessions(userId)).filter(
    (row) => row.deviceId === deviceId,
  );
  await expect(
    new D1AccountRepository(d1, other.id).revokeManagedSession(userId, first.managementId),
  ).rejects.toThrow("SESSION_EXPIRED");
  expect(await source.revokeManagedSession(userId, first.managementId)).toBe(true);
  expect(await rows(userId)).toHaveLength(1);
  expect(await source.revokeManagedSession(userId, second.managementId)).toBe(true);
  expect(await rows(userId)).toStrictEqual([]);
});

it("logs out the rotated family atomically without transferring a mismatched cookie", async () => {
  const user = await register();
  const other = await register();
  const current = session(user);
  const target = subscription();
  await push.subscribe(current, target);
  await push.subscribe(session(other), subscription());
  const next = rotation(user);
  expect(await new D1AccountRepository(d1, current.id).rotateSession(next)).toBe(true);
  await accounts.removeSession(current.id, other.deviceHash);
  expect(await rows(other.bundle.id)).toHaveLength(1);
  expect(await push.endpoint({ ...current, id: next.nextId })).toBe(target.endpoint);
  await accounts.removeSession(current.id, user.deviceHash);
  expect(await rows(current.userId)).toStrictEqual([]);
  expect(await push.subscribe({ ...current, id: next.nextId }, target)).toBe(false);
  await accounts.removeSession("", other.deviceHash);
  expect(await rows(other.bundle.id)).toStrictEqual([]);
});

it("rechecks sender write access, recipient membership and the latest page at dispatch", async () => {
  const owner = await register();
  const member = await register();
  const outsider = await register();
  for (const user of [owner, member, outsider]) await push.subscribe(session(user), subscription());
  const workspaceId = crypto.randomUUID();
  const metadata = owner.bundle.vaults[0].master;
  const access = { vaultId: owner.bundle.vaults[0].id, keyVersion: 1, wrappedKey: metadata };
  await accounts.createWorkspace(owner.bundle.id, {
    id: workspaceId,
    ownerId: owner.bundle.id,
    metadata,
    access,
  });
  const invite = {
    id: crypto.randomUUID(),
    workspaceId,
    tokenHash: "invite",
    encryptedKey: metadata,
    expiresAt: Date.now() + 60000,
    role: "viewer" as const,
  };
  await accounts.addInvitation(invite);
  const join = workspaceJoin(member.bundle);
  await accounts.joinWorkspace(member.bundle.id, invite.id, invite.tokenHash, join);
  const page = mutation(workspaceId);
  const mention = {
    senderId: owner.bundle.id,
    sessionId: owner.sessionHash,
    workspaceId,
    pageId: page.item.id,
  };
  expect(await push.recipients(member.bundle.id, mention)).toStrictEqual([]);
  await items.push(owner.bundle.id, page);
  expect(await push.recipients(member.bundle.id, mention)).toHaveLength(1);
  expect(await push.recipients(owner.bundle.id, mention)).toStrictEqual([]);
  expect(await push.recipients(outsider.bundle.id, mention)).toStrictEqual([]);
  const reply = { ...mention, senderId: member.bundle.id, sessionId: member.sessionHash };
  expect(await push.recipients(owner.bundle.id, reply)).toStrictEqual([]);
  await accounts.changeWorkspaceRole(owner.bundle.id, workspaceId, join.membershipId, "editor");
  expect(await push.recipients(owner.bundle.id, reply)).toHaveLength(1);
  await accounts.removeSession(member.sessionHash);
  expect(await push.recipients(owner.bundle.id, reply)).toStrictEqual([]);
  const removal = mutation(workspaceId, page.item.id, 1);
  await items.push(owner.bundle.id, { ...removal, item: { ...removal.item, deleted: true } });
  expect(await push.recipients(member.bundle.id, mention)).toStrictEqual([]);
});
