import * as v from "valibot";
import {
  loginOptionsResponseSchema,
  pageSocketMessageSchema,
  reauthOptionsResponseSchema,
} from "../packages/shared/src/index";
import { generateDeviceKeyPair, signDeviceProof } from "../packages/crypto/src/index";
import {
  registerFixtureHooks,
  db,
  accounts,
  env,
  bucket,
  register,
  addDevice,
  request,
  candidateHoldBody,
  loseAccess,
  pendingWrite,
  signedAssertion,
  authenticator,
  workspaceState,
  workspaceChange,
} from "./security-audit.fixture";
import { requireValue } from "../tests/fixtures/required";
import { expect, spyOn, test } from "bun:test";
import { app } from "../apps/api/src/index";
import { PageRoom } from "../apps/api/src/sync/page-room";
import { D1AccountRepository, D1ItemRepository } from "../packages/db/src/index";
import { randomToken, tokenHash } from "../packages/auth/src/index";
import { encode, decode } from "../packages/crypto/src/index";
import { encryptedItem } from "../tests/fixtures/encrypted"; // Unfixed findings remain characterizations; SA-01 asserts rejection without persisted effects.
registerFixtureHooks();
test.each(
  [
    { kind: "valid", details: {} },
    { kind: "origin", details: { origin: "https://other.example.org" } },
    { kind: "rpId", details: { rpId: "other.example.org" } },
    { kind: "challenge", details: {} },
    { kind: "no-uv", details: { flags: 1 } },
    { kind: "no-up", details: { flags: 4 } },
    { kind: "signature", details: {} },
    { kind: "no-handle", details: {} },
    { kind: "counter-zero", details: { counter: 0 } },
  ].flatMap((control) => (["login", "reauth"] as const).map((purpose) => ({ ...control, purpose }))),
)("WebAuthn real-signature control: $purpose / $kind", async ({ kind, details, purpose }) => {
  const { pair, user } = await authenticator();
  const session = await accounts.session(await tokenHash(user.token));
  const options = await app.request(
    await request(
      `/auth/${purpose}/options`,
      user.token,
      {},
      `__Host-veylo_device=${user.deviceToken}`,
    ),
    undefined,
    env,
  );
  const challengeCookie = requireValue(options.headers.get("Set-Cookie")).split(";")[0];
  const optionsBody = v.parse(
    purpose === "login" ? loginOptionsResponseSchema : reauthOptionsResponseSchema,
    await options.json(),
  );
  const devicePair = await generateDeviceKeyPair(optionsBody.deviceId);
  const deviceProof = {
    deviceId: devicePair.deviceId,
    signPublicKey: devicePair.signPublicKey,
    encryptPublicKey: devicePair.encryptPublicKey,
    signature: await signDeviceProof(devicePair.signPrivateKey, {
      purpose,
      challenge: optionsBody.challenge,
      deviceId: devicePair.deviceId,
      signPublicKey: devicePair.signPublicKey,
      encryptPublicKey: devicePair.encryptPublicKey,
    }),
  };
  const assertion = await signedAssertion(
    pair,
    user.credentialId,
    kind === "challenge" ? randomToken() : optionsBody.challenge,
    {
      userHandle:
        kind === "no-handle" ? undefined : encode(new TextEncoder().encode(user.bundle.id)),
      details,
    },
  );
  if (kind === "signature") {
    const signature = decode(assertion.response.signature);
    signature[signature.length - 1] ^= 1;
    assertion.response.signature = encode(signature);
  }
  const response = await app.request(
    await request(
      `/auth/${purpose}/verify`,
      user.token,
      { response: assertion, deviceProof },
      `${challengeCookie}; __Host-veylo_device=${user.deviceToken}`,
    ),
    undefined,
    env,
  );
  const accepted =
    ["valid", "counter-zero"].includes(kind) || (purpose === "reauth" && kind === "no-handle");
  expect(response.status).toBe(accepted ? 200 : 400);
  if (accepted)
    expect(await response.json()).toMatchObject(
      purpose === "login" ? { userId: user.bundle.id, approved: true } : { ok: true },
    );
  else {
    expect(await response.json()).toEqual({ error: "PASSKEY_INVALID" });
    expect(response.headers.get("Set-Cookie") ?? "").not.toContain("__Host-veylo_session=");
    expect((await accounts.passkey(user.credentialId))?.counter).toBe(0);
    expect(await accounts.session(await tokenHash(user.token))).toEqual(session);
  }
});
test.each(
  ["rename", "invite", "stop", "join"].flatMap((target) =>
    ["revoke", "logout-all", "expire"].map((loss) => ({ target, loss })),
  ),
)("SA-01: workspace $target rejects $loss without partial changes", async ({ target, loss }) => {
  const user = await register();
  await addDevice(user.bundle.id, "approved");
  const write = await workspaceChange(user, target);
  const before = await workspaceState(write.workspace.id);
  const held = await candidateHoldBody(
    await request(write.path, user.token, write.body, "", write.method),
  );
  try {
    await loseAccess(user, loss);
  } finally {
    held.resume();
  }
  expect((await held.response).status).toBe(401);
  expect(await workspaceState(write.workspace.id)).toEqual(before);
});
test.each(["keys", "stop"])(
  "SA-01: %s rechecks recent authentication at commit",
  async (target) => {
    const user = await register();
    const write =
      target === "keys" ? await pendingWrite(user, "keys") : await workspaceChange(user, "stop");
    const held = await candidateHoldBody(
      await request(write.path, user.token, write.body, "", write.method),
    );
    try {
      await loseAccess(user, "reauth");
    } finally {
      held.resume();
    }
    expect((await held.response).status).toBe(403);
    expect((await accounts.account(user.bundle.id))?.bundleVersion).toBe(1);
    if ("workspace" in write)
      expect((await accounts.vault(user.bundle.id, write.workspace.id))?.keyVersion).toBe(1);
  },
);
test.each(["revoke", "logout-all", "expire"])(
  "SA-01: file upload cleans its own R2 object after %s at registration",
  async (loss) => {
    const user = await register();
    await addDevice(user.bundle.id, "approved");
    const write = await pendingWrite(user, "file");
    const gate = spyOn(D1AccountRepository.prototype, "addAttachment");
    const original = gate.getMockImplementation();
    if (!original) throw new Error("Missing attachment implementation");
    gate.mockImplementation(async function (this: D1AccountRepository, ...args) {
      expect((await bucket.list({ prefix: `${user.bundle.id}/` })).objects).toHaveLength(1);
      await loseAccess(user, loss);
      return original.apply(this, args);
    });
    try {
      const response = await app.request(
        await request(write.path, user.token, write.body, "", write.method),
        undefined,
        env,
      );
      expect(response.status).toBe(401);
      expect(await accounts.attachment(write.path.slice("/files/".length))).toBeUndefined();
      expect((await bucket.list({ prefix: `${user.bundle.id}/` })).objects).toHaveLength(0);
    } finally {
      gate.mockRestore();
    }
  },
);
test.each(
  ["revoke", "logout-all", "expire"].flatMap((loss) =>
    [0, 1].map((baseVersion) => ({ loss, baseVersion })),
  ),
)(
  "SA-01: WebSocket rejects $loss at persistence (baseVersion $baseVersion)",
  async ({ loss, baseVersion }) => {
    const user = await register();
    await addDevice(user.bundle.id, "approved");
    const item = encryptedItem({ vaultId: user.bundle.vaults[0].id });
    const repository = new D1ItemRepository(db);
    if (baseVersion)
      await repository.push(user.bundle.id, { id: item.revisionId, baseVersion: 0, item });
    const next = { ...item, revisionId: crypto.randomUUID() };
    const messages: string[] = [];
    const socket = {
      deserializeAttachment: () => ({
        userId: user.bundle.id,
        sessionId: sessionHash,
        pageId: item.id,
        sessionExpiresAt: Date.now() + 600000,
      }),
      send: (message: string) => messages.push(message),
      serializeAttachment: () => {},
      close: () => {},
    };
    const sessionHash = await tokenHash(user.token);
    const gate = spyOn(D1ItemRepository.prototype, "push");
    const original = gate.getMockImplementation();
    if (!original) throw new Error("Missing item implementation");
    gate.mockImplementation(async function (this: D1ItemRepository, ...args) {
      await loseAccess(user, loss);
      return original.apply(this, args);
    });
    const room = new PageRoom(
      { id: { equals: () => true }, acceptWebSocket() {}, getWebSockets: () => [] },
      env,
    );
    try {
      await room.webSocketMessage(
        socket,
        JSON.stringify({ id: next.revisionId, baseVersion, item: next }),
      );
      expect(messages.map((message) => v.parse(pageSocketMessageSchema, JSON.parse(message)))).toEqual(
        [
          {
            type: "error",
            mutationId: next.revisionId,
            status: 401,
            data: { error: "SYNC_FAILED" },
          },
        ],
      );
      expect((await repository.pull(user.bundle.id, 0)).events.map((event) => event.item)).toEqual(
        baseVersion ? [item] : [],
      );
    } finally {
      gate.mockRestore();
    }
  },
);
test.each(["revoke", "logout-all", "expire", "reauth"])(
  "SA-01: ending sessions rejects %s at persistence",
  async (loss) => {
    const user = await register();
    await addDevice(user.bundle.id, "approved");
    const gate = spyOn(D1AccountRepository.prototype, "removeSessions");
    const original = gate.getMockImplementation();
    if (!original) throw new Error("Missing session implementation");
    let before: Awaited<ReturnType<typeof accounts.listSessions>> = [];
    gate.mockImplementation(async function (this: D1AccountRepository, userId) {
      gate.mockRestore();
      await loseAccess(user, loss);
      before = await accounts.listSessions(userId);
      return original.call(this, userId);
    });
    try {
      const response = await app.request(
        await request("/sessions/revoke", user.token, {}),
        undefined,
        env,
      );
      expect(response.status).toBe(loss === "reauth" ? 403 : 401);
      expect(await accounts.listSessions(user.bundle.id)).toEqual(before);
    } finally {
      gate.mockRestore();
    }
  },
);
