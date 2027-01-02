import { expect, test } from "bun:test";
import * as v from "valibot";
import { tokenHash } from "../packages/auth/src/index";
import {
  acceptWorkspaceOffer,
  createWorkspaceOffer,
  retiredWorkspaceDevices,
  workspaceCheckpointDigest,
  createWorkspaceKeyGrants,
  decryptItem,
  decryptWorkspaceName,
  encode,
  encryptItem,
  encryptWorkspaceInvitation,
  generateDeviceKeyPair,
  generateRecoveryKey,
  itemKey,
  newWorkspace,
  openWorkspaceInvitation,
  openWorkspaceKeyGrant,
  rotateWorkspaceForMembers,
  setupVault,
  signDeviceProof,
  signWorkspaceCheckpoint,
  unlockWorkspaces,
  workspaceKeyBytes,
  wrapWorkspaceKey,
} from "../packages/crypto/src/index";
import { D1AccountRepository, database, eq, schema } from "../packages/db/src/index";
import { type WorkspaceAdmission, PQ_REVIEW, PQ_SUITE, WORKSPACE_GRANT_SUITE, requireValue, workspaceSchema } from "../packages/shared/src/index";
import { encryptedItem } from "../tests/fixtures/encrypted";
import { db, registerFixtureHooks, request } from "./worker-runtime.fixture";

registerFixtureHooks();

async function createAccountSession(label: string) {
  const setup = await setupVault(generateRecoveryKey());
  const token = `runtime-${label}-${crypto.randomUUID()}`;
  const sessionHash = await tokenHash(token);
  const device = await generateDeviceKeyPair(crypto.randomUUID());
  const accounts = new D1AccountRepository(db);
  expect(
    await accounts.register({
      bundle: setup.bundle,
      deviceId: device.deviceId,
      deviceHash: crypto.randomUUID(),
      name: `${label}-device`,
      sessionHash,
      expiresAt: Date.now() + 600_000,
      credential: { id: crypto.randomUUID(), publicKey: "AAAA", counter: 0, transports: [] },
    }),
  ).toBe(true);
  expect(
    await accounts.enrollDeviceKey(setup.bundle.id, device.deviceId, {
      signPublicKey: device.signPublicKey,
      encryptPublicKey: device.encryptPublicKey,
      keyFingerprint: device.fingerprint,
    }),
  ).toBe(true);
  return {
    setup,
    device,
    headers: { Cookie: `__Host-veylo_session=${token}` },
  };
}

async function addSecondApprovedDevice(userId: string, approverDeviceId: string, label: string) {
  const token = `runtime-${label}-${crypto.randomUUID()}`;
  const sessionHash = await tokenHash(token);
  const device = await generateDeviceKeyPair(crypto.randomUUID());
  const now = Date.now();
  await database(db).insert(schema.devices).values({
    id: device.deviceId,
    userId,
    tokenHash: crypto.randomUUID(),
    name: `${label}-second-device`,
    status: "approved",
    approvedAt: now,
    approvedByDeviceId: approverDeviceId,
    signPublicKey: device.signPublicKey,
    encryptPublicKey: device.encryptPublicKey,
    keyFingerprint: device.fingerprint,
    createdAt: now,
    lastSeenAt: now,
  });
  await database(db).insert(schema.sessions).values({
    id: sessionHash,
    userId,
    deviceId: device.deviceId,
    expiresAt: now + 600_000,
    reauthAt: now,
    createdAt: now,
  });
  return { device, headers: { Cookie: `__Host-veylo_session=${token}` } };
}

test("rotates shared workspace with 3 accounts, delivers E2E grants to multi-device retained members, and cuts off removed members in workerd", async () => {
  const owner = await createAccountSession("owner");
  const memberB = await createAccountSession("member-b");
  const memberB2 = await addSecondApprovedDevice(
    memberB.setup.bundle.id,
    memberB.device.deviceId,
    "member-b2",
  );
  const memberC = await createAccountSession("member-c");

  const workspace = await newWorkspace(owner.setup.bundle, owner.setup.keys, "Runtime Shared");
  await unlockWorkspaces(owner.setup.keys, owner.setup.bundle, [workspace]);

  const callJson = async (
    path: string,
    method: string,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    request(path, {
      method,
      headers: {
        ...(PQ_REVIEW && { "X-Veylo-Suite": PQ_SUITE }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  if (PQ_REVIEW) {
    const missingSuiteResponse = await request("/workspaces", {
      method: "POST",
      headers: owner.headers,
      body: JSON.stringify(workspace),
    });
    expect(missingSuiteResponse.status).toBe(400);
    expect(await missingSuiteResponse.json()).toEqual({ error: "CLIENT_UPDATE_REQUIRED" });
  }

  expect((await callJson("/workspaces", "POST", workspace, owner.headers)).status).toBe(201);

  // Invite & join member B and member C.
  const rawV1 = await workspaceKeyBytes(owner.setup.keys, owner.setup.bundle, workspace);
  const joinAccount = async (account: typeof memberB) => {
    const inviteId = crypto.randomUUID();
    const inviteToken = encode(crypto.getRandomValues(new Uint8Array(32)));
    const inviteSecret = encode(crypto.getRandomValues(new Uint8Array(32)));
    const encryptedKey = await encryptWorkspaceInvitation(
      rawV1,
      workspace.id,
      inviteId,
      inviteSecret,
    );
    expect(
      (
        await callJson(
          `/workspaces/${workspace.id}/invitations`,
          "POST",
          { id: inviteId, token: inviteToken, encryptedKey, keyVersion: 1, role: "editor" },
          owner.headers,
        )
      ).status,
    ).toBe(201);
    const openedRaw = await openWorkspaceInvitation(encryptedKey, workspace.id, inviteId, inviteSecret);
    const membershipId = crypto.randomUUID();
    const access = await wrapWorkspaceKey(
      account.setup.bundle,
      account.setup.keys,
      workspace.id,
      openedRaw,
      undefined,
      membershipId,
    );
    openedRaw.fill(0);
    expect(
      (
        await callJson(
          "/workspaces/join",
          "POST",
          { id: inviteId, token: inviteToken, membershipId, access, keyVersion: 1 },
          account.headers,
        )
      ).status,
    ).toBe(200);
    return membershipId;
  };
  const membershipB = await joinAccount(memberB);
  const membershipC = await joinAccount(memberC);
  rawV1.fill(0);

  // Owner pushes v1 item.
  const pageId = crypto.randomUUID();
  const v1Item = await encryptItem(
    requireValue(owner.setup.keys.get(workspace.id)),
    workspace.id,
    1,
    pageId,
    { ...encryptedItem({ id: pageId, vaultId: workspace.id }), title: "V1 shared note" },
  );
  expect(
    (
      await callJson(
        "/sync",
        "POST",
        { id: v1Item.revisionId, baseVersion: 0, item: v1Item },
        owner.headers,
      )
    ).status,
  ).toBe(200);

  // Owner fetches recipients (owner and three member devices) and rotates while removing C.
  const recipientsRes = await callJson(
    `/workspaces/${workspace.id}/recipients`,
    "GET",
    undefined,
    owner.headers,
  );
  expect(recipientsRes.status).toBe(200);
  const allRecipients = (await recipientsRes.json()) as {
    membershipId: string;
    userId: string;
    role: "editor" | "viewer";
    deviceId: string;
    keyFingerprint: string;
    signPublicKey: string;
    encryptPublicKey: string;
  }[];
  expect(allRecipients).toHaveLength(4);

  const retainedRecipients = allRecipients.filter((r) => r.membershipId !== membershipC);
  const { nextWorkspace, currentKeyBytes } = await rotateWorkspaceForMembers(
    owner.setup.bundle,
    owner.setup.keys,
    workspace,
  );
  const checkpoint = await signWorkspaceCheckpoint(owner.device.signPrivateKey, {
    v: 1,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId: workspace.id,
    ownerId: owner.setup.bundle.id,
    ownerDeviceId: owner.device.deviceId,
    ownerSignPublicKey: owner.device.signPublicKey,
    ownerEncryptPublicKey: owner.device.encryptPublicKey,
    rotationId: crypto.randomUUID(),
    metadata: requireValue(nextWorkspace.metadata),
    removedMembershipIds: [membershipC],
    ownerKeyFingerprint: owner.device.fingerprint,
    keyVersion: 2,
    historyDigest: requireValue(nextWorkspace.history).head.digest,
    members: retainedRecipients.filter((r) => r.deviceId !== memberB2.device.deviceId),
    recipients: retainedRecipients,
    rotatedAt: Date.now(),
  });
  const grants = await createWorkspaceKeyGrants({
    workspaceKeyBytes: currentKeyBytes,
    checkpoint,
    approverDevice: owner.device,
    recipients: retainedRecipients,
  });
  currentKeyBytes.fill(0);

  const rotateBody = {
    rotationId: checkpoint.rotationId,
    baseVersion: 1,
    baseMetadata: workspace.metadata,
    metadata: requireValue(nextWorkspace.metadata),
    history: requireValue(nextWorkspace.history),
    removedMembershipIds: [membershipC],
    checkpoint,
    grants: grants.map(({ checkpoint: _checkpoint, ...grant }) => grant),
  };
  const rotRes = await callJson(`/workspaces/${workspace.id}/rotate`, "POST", rotateBody, owner.headers);
  expect(await rotRes.json()).toEqual({ ok: true, replayed: false });
  const replayRes = await callJson(
    `/workspaces/${workspace.id}/rotate`,
    "POST",
    rotateBody,
    owner.headers,
  );
  expect(await replayRes.json()).toEqual({ ok: true, replayed: true });
  expect(
    (
      await callJson(
        `/workspaces/${workspace.id}/rotate`,
        "POST",
        { ...rotateBody, removedMembershipIds: [] },
        owner.headers,
      )
    ).status,
  ).toBe(400);

  // Removed member C loses access immediately.
  const cList = v.parse(
    v.array(workspaceSchema),
    await (await callJson("/workspaces", "GET", undefined, memberC.headers)).json(),
  );
  expect(cList.some((w) => w.id === workspace.id)).toBe(false);
  const cPullRes = await callJson(
    `/sync?workspace=${workspace.id}&cursor=0`,
    "GET",
    undefined,
    memberC.headers,
  );
  expect(cPullRes.status).toBe(404);
  expect(await cPullRes.json()).toEqual({ error: "NOT_FOUND" });
  const cStaleItem = encryptedItem({ id: crypto.randomUUID(), vaultId: workspace.id });
  expect(
    (
      await callJson(
        "/sync",
        "POST",
        { id: cStaleItem.revisionId, baseVersion: 0, item: cStaleItem },
        memberC.headers,
      )
    ).status,
  ).toBe(404);
  expect(
    await (
      await callJson(`/workspaces/${workspace.id}/history/2`, "GET", undefined, memberC.headers)
    ).json(),
  ).toEqual([]);
  const cGrantOpt = await callJson(
    `/workspaces/${workspace.id}/grant/options`,
    "POST",
    {},
    memberC.headers,
  );
  expect(cGrantOpt.status).toBe(404);

  const claim = async (devHeaders: typeof memberB.headers, devPair: typeof memberB.device) => {
    const optRes = await callJson(`/workspaces/${workspace.id}/grant/options`, "POST", {}, devHeaders);
    const { challenge } = (await optRes.json()) as { challenge: string };
    const challengeCookie = optRes.headers.get("set-cookie")?.split(";")[0] ?? "";
    const proof = {
      deviceId: devPair.deviceId,
      signPublicKey: devPair.signPublicKey,
      encryptPublicKey: devPair.encryptPublicKey,
      signature: await signDeviceProof(devPair.signPrivateKey, {
        purpose: "workspace-grant",
        challenge,
        deviceId: devPair.deviceId,
        signPublicKey: devPair.signPublicKey,
        encryptPublicKey: devPair.encryptPublicKey,
      }),
    };
    const claimRes = await callJson(
      `/workspaces/${workspace.id}/grant`,
      "POST",
      { deviceProof: proof },
      { Cookie: `${devHeaders.Cookie}; ${challengeCookie}` },
    );
    expect(claimRes.status).toBe(200);
    const { grant } = (await claimRes.json()) as { grant: (typeof grants)[number] };

    return grant;
  };

  // Retained member B claims grant on both B1 and B2, opens key, and fails closed on wrong pin.
  for (const [label, devHeaders, devPair] of [
    ["b1", memberB.headers, memberB.device],
    ["b2", memberB2.headers, memberB2.device],
  ] as const) {
    const bList = v.parse(
      v.array(workspaceSchema),
      await (await callJson("/workspaces", "GET", undefined, devHeaders)).json(),
    );
    const bEntry = requireValue(bList.find((w) => w.id === workspace.id));
    expect(bEntry.grantRequired).toBe(true);
    expect(bEntry.access).toBeUndefined();
    expect(bEntry.keyVersion).toBe(2);

    const grant = await claim(devHeaders, devPair);
    await expect(
      openWorkspaceKeyGrant({
        grant,
        targetUserId: memberB.setup.bundle.id,
        targetDevice: devPair,
        pinnedOwnerKeyFingerprint: "Z".repeat(43),
      }),
    ).rejects.toThrow("端末鍵ピン");

    const opened = await openWorkspaceKeyGrant({
      grant,
      targetUserId: memberB.setup.bundle.id,
      targetDevice: devPair,
      pinnedOwnerKeyFingerprint: owner.device.fingerprint,
    });
    const newAccess = await wrapWorkspaceKey(
      memberB.setup.bundle,
      memberB.setup.keys,
      workspace.id,
      opened.rawKey,
      bEntry.history,
      membershipB,
    );
    opened.rawKey.fill(0);
    expect(
      (
        await callJson(
          `/workspaces/${workspace.id}/access`,
          "PUT",
          { membershipId: membershipB, keyVersion: 2, access: newAccess },
          devHeaders,
        )
      ).status,
    ).toBe(404);

    const keysMap = new Map(memberB.setup.keys);
    const unlockedEntry = { ...bEntry, access: newAccess };
    await unlockWorkspaces(keysMap, memberB.setup.bundle, [unlockedEntry]);
    expect(
      await decryptWorkspaceName(requireValue(keysMap.get(workspace.id)), unlockedEntry),
    ).toBe("Runtime Shared");
    const decryptedOld = await decryptItem(itemKey(keysMap, v1Item), v1Item);
    expect(decryptedOld).toMatchObject({ title: "V1 shared note" });

    const postList = v.parse(
      v.array(workspaceSchema),
      await (await callJson("/workspaces", "GET", undefined, devHeaders)).json(),
    );
    expect(postList.find((w) => w.id === workspace.id)?.grantRequired).toBe(true);

    // Both devices know generation 2. Revoking B2 must also fence fresh writes from B1.
    if (label === "b2") {
      const revoke = await callJson(`/devices/${devPair.deviceId}/revoke`, "POST", {}, memberB.headers);
      expect(revoke.status).toBe(200);
    }
    const v2Item = await encryptItem(
      requireValue(keysMap.get(workspace.id)),
      workspace.id,
      2,
      crypto.randomUUID(),
      { title: "V2 by retained member" },
    );
    const write = await callJson(
      "/sync",
      "POST",
      { id: v2Item.revisionId, baseVersion: 0, item: v2Item },
      memberB.headers,
    );
    expect(write.status).toBe(label === "b1" ? 200 : 403);
  }

  const history = new Map([[2, nextWorkspace.history]]);
  const loadHistory = async (_id: string, head: { keyVersion: number }) =>
    requireValue(history.get(head.keyVersion));
  let current = nextWorkspace;
  let previous = checkpoint;
  const ownerRecipient = requireValue(
    retainedRecipients.find((r) => r.userId === owner.setup.bundle.id),
  );
  const b1 = requireValue(retainedRecipients.find((r) => r.deviceId === memberB.device.deviceId));
  const advance = async (
    recipients: typeof retainedRecipients,
    removedMembershipIds: string[],
    admission?: WorkspaceAdmission,
  ) => {
    await unlockWorkspaces(owner.setup.keys, owner.setup.bundle, [current], loadHistory);
    const rotation = await rotateWorkspaceForMembers(owner.setup.bundle, owner.setup.keys, current);
    const next = rotation.nextWorkspace;
    const signed = await signWorkspaceCheckpoint(owner.device.signPrivateKey, {
      ...previous,
      previousCheckpointDigest: await workspaceCheckpointDigest(previous),
      retiredDeviceIds: retiredWorkspaceDevices(previous, recipients, admission),
      admission,
      rotationId: crypto.randomUUID(),
      metadata: requireValue(next.metadata),
      removedMembershipIds,
      keyVersion: next.keyVersion,
      historyDigest: next.history.head.digest,
      members: recipients,
      recipients,
      rotatedAt: Date.now(),
    });
    const batch = await createWorkspaceKeyGrants({
      workspaceKeyBytes: rotation.currentKeyBytes,
      checkpoint: signed,
      approverDevice: owner.device,
      recipients,
    });
    rotation.currentKeyBytes.fill(0);
    const response = await callJson(
      `/workspaces/${workspace.id}/rotate`,
      "POST",
      {
        rotationId: signed.rotationId,
        baseVersion: current.keyVersion,
        baseMetadata: current.metadata,
        metadata: next.metadata,
        history: next.history,
        removedMembershipIds,
        checkpoint: signed,
        grants: batch.map(({ checkpoint: _checkpoint, ...grant }) => grant),
      },
      owner.headers,
    );
    expect(await response.json()).toEqual({ ok: true, replayed: false });
    current = next;
    previous = signed;
    history.set(current.keyVersion, current.history);
    await unlockWorkspaces(owner.setup.keys, owner.setup.bundle, [current], loadHistory);
  };
  const rejoin = async () => {
    const offer = createWorkspaceOffer({
      workspaceId: workspace.id,
      ownerId: owner.setup.bundle.id,
      ownerDeviceId: owner.device.deviceId,
      ownerKeyFingerprint: owner.device.fingerprint,
      role: "editor",
      previousCheckpointDigest: await workspaceCheckpointDigest(previous),
    });
    const admission = await acceptWorkspaceOffer(offer, memberC.setup.bundle.id, memberC.device);
    await advance([ownerRecipient, b1, admission.recipient], [], admission);
    const list = v.parse(
      v.array(workspaceSchema),
      await (await callJson("/workspaces", "GET", undefined, memberC.headers)).json(),
    );
    expect(list.find((w) => w.id === workspace.id)?.membershipId).toBe(offer.requestId);
    return offer.requestId;
  };
  // B1 can resume after excluding B2. C leaves and rejoins on the same device.
  await advance([ownerRecipient, b1], []);
  const restored = await openWorkspaceKeyGrant({
    grant: await claim(memberB.headers, memberB.device),
    targetUserId: memberB.setup.bundle.id,
    targetDevice: memberB.device,
    pinnedOwnerKeyFingerprint: owner.device.fingerprint,
  });
  const access = await wrapWorkspaceKey(
    memberB.setup.bundle,
    memberB.setup.keys,
    workspace.id,
    restored.rawKey,
    current.history,
    membershipB,
  );
  restored.rawKey.fill(0);
  await unlockWorkspaces(
    memberB.setup.keys,
    memberB.setup.bundle,
    [{ ...current, membershipId: membershipB, access }],
    loadHistory,
  );
  const resumed = await encryptItem(
    requireValue(memberB.setup.keys.get(workspace.id)),
    workspace.id,
    current.keyVersion,
    crypto.randomUUID(),
    { title: "Resumed" },
  );
  expect(
    (
      await callJson(
        "/sync",
        "POST",
        { id: resumed.revisionId, baseVersion: 0, item: resumed },
        memberB.headers,
      )
    ).status,
  ).toBe(200);
  expect(
    await decryptItem(requireValue(owner.setup.keys.get(workspace.id)), resumed),
  ).toMatchObject({ title: "Resumed" });
  const rejoined = await rejoin();
  expect(rejoined).not.toBe(membershipC);
  await advance(previous.recipients, []);
  const leave = (id: string) =>
    callJson(`/workspaces/${workspace.id}/members/${id}`, "DELETE", {}, memberC.headers);
  expect((await leave(rejoined)).status).toBe(200);
  await advance([ownerRecipient, b1], [rejoined]);
  const latest = await rejoin();
  expect(latest).not.toBe(rejoined);
  expect((await leave(rejoined)).status).toBe(404);
  const oldKey = requireValue(owner.setup.keys.get(workspace.id));
  await advance([ownerRecipient], [membershipB, latest]);
  const fresh = await encryptItem(
    requireValue(owner.setup.keys.get(workspace.id)),
    workspace.id,
    current.keyVersion,
    crypto.randomUUID(),
    { title: "Owner only" },
  );
  await expect(decryptItem(oldKey, fresh)).rejects.toThrow();
  expect(
    (
      await callJson(
        "/sync",
        "POST",
        { id: fresh.revisionId, baseVersion: 0, item: fresh },
        owner.headers,
      )
    ).status,
  ).toBe(200);
  for (const former of [memberB, memberC]) {
    expect(
      (await callJson(`/sync?workspace=${workspace.id}&cursor=0`, "GET", undefined, former.headers))
        .status,
    ).toBe(404);
    expect(
      (await callJson(`/workspaces/${workspace.id}/grant/options`, "POST", {}, former.headers))
        .status,
    ).toBe(404);
  }

  // Verify database state: C has no membership or grant rows left.
  const cRow = await database(db)
    .select()
    .from(schema.workspaceMembers)
    .where(eq(schema.workspaceMembers.userId, memberC.setup.bundle.id))
    .get();
  expect(cRow).toBeUndefined();
});
