import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import {
  type CollaborationRuntime,
  PageCollaboration,
  type PageCollaborator,
  pickCollaboratorColor,
} from "@/application/pages/page-collaboration.client";
import { loadPage, type PageDocument } from "@/application/pages/page-crdt.client";
import { type VaultState, useVault } from "@/application/vault-state.client";
import { createItem } from "@veylo/core";
import {
  encryptPageAwareness,
  generateRecoveryKey,
  newWorkspace,
  setupVault,
  unlockWorkspaces,
} from "@veylo/crypto";
import type { AwarenessMessage, AwarenessRequest, Session } from "@veylo/shared";

type Peer = {
  userId: string;
  displayName: string;
  runtime: CollaborationRuntime;
  collaboration: PageCollaboration;
  page: PageDocument;
  vaultState: Partial<VaultState>;
  sent: AwarenessRequest[];
  container: HTMLDivElement;
  root: Root;
  latest: { collaborators: PageCollaborator[]; hasRemotePeers: boolean };
};

const peers: Peer[] = [];

function mountPresenceObserver(peer: Peer): void {
  function Observer() {
    peer.latest = peer.collaboration.usePresence(peer.page.id);
    return createElement("div");
  }
  flushSync(() => {
    peer.root.render(createElement(Observer));
  });
}

async function createPeer(options: {
  userId: string;
  displayName?: string;
  sharedKeys: CollaborationRuntime["keys"];
  sharedWorkspace: NonNullable<VaultState["workspaces"][number]>;
  pageId: string;
  bundle: NonNullable<VaultState["bundle"]>;
}): Promise<Peer> {
  const sent: AwarenessRequest[] = [];
  const runtime: CollaborationRuntime = {
    keys: options.sharedKeys,
    loadedVaultId: options.sharedWorkspace.id,
    socket: {
      ready: true,
      sendAwareness: (message: AwarenessRequest) => {
        sent.push(message);
        return true;
      },
    },
  };
  const collaboration = new PageCollaboration(runtime);
  const page = loadPage({ ...createItem(), id: options.pageId }, options.pageId);
  const session: Session = {
    approved: true,
    userId: options.userId,
    deviceId: crypto.randomUUID(),
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const peerWorkspace =
    options.sharedWorkspace.ownerId === options.userId
      ? options.sharedWorkspace
      : {
          ...options.sharedWorkspace,
          membershipId: crypto.randomUUID(),
          role: "editor" as const,
        };
  const peer: Peer = {
    userId: options.userId,
    displayName: options.displayName ?? "",
    runtime,
    collaboration,
    page,
    vaultState: {
      phase: "open",
      session,
      accountId: options.userId,
      accountDisplayName: options.displayName,
      bundle: { ...options.bundle, id: options.userId },
      workspaces: [peerWorkspace],
      workspaceId: options.sharedWorkspace.id,
      pendingKeys: undefined,
      pendingLogout: false,
      deviceRevoked: false,
    },
    sent,
    container,
    root,
    latest: { collaborators: [], hasRemotePeers: false },
  };
  peers.push(peer);
  mountPresenceObserver(peer);
  return peer;
}

function withPeerState<T>(peer: Peer, action: () => T): T {
  useVault.setState(peer.vaultState);
  return action();
}

async function relayAll(from: Peer, to: Peer): Promise<number> {
  const queued = from.sent.splice(0);
  for (const request of queued) {
    const message: AwarenessMessage = {
      type: "awareness",
      pageId: request.pageId,
      senderId: from.userId,
      keyVersion: request.keyVersion,
      envelope: request.envelope,
    };
    await withPeerState(to, () => to.collaboration.receiveAwareness(message));
  }
  return queued.length;
}

async function setupTwoPeers() {
  const owner = await setupVault(generateRecoveryKey());
  const rawWorkspace = await newWorkspace(owner.bundle, owner.keys, "Team");
  await unlockWorkspaces(owner.keys, owner.bundle, [rawWorkspace]);
  const sharedKeys = owner.keys;
  const workspace = { ...rawWorkspace, name: "Team" };
  const keyVersion = rawWorkspace.keyVersion ?? 1;
  const pageId = crypto.randomUUID();
  const peerA = await createPeer({
    userId: owner.bundle.id,
    displayName: "Alice",
    sharedKeys,
    sharedWorkspace: workspace,
    pageId,
    bundle: owner.bundle,
  });
  const peerB = await createPeer({
    userId: crypto.randomUUID(),
    displayName: "Bob",
    sharedKeys,
    sharedWorkspace: workspace,
    pageId,
    bundle: owner.bundle,
  });
  return {
    peerA,
    peerB,
    workspace,
    keyVersion,
    pageId,
    sharedKeys,
    bundle: owner.bundle,
  };
}

beforeEach(() => {
  useVault.reset();
});

afterEach(() => {
  for (const peer of peers.splice(0)) {
    flushSync(() => peer.root.unmount());
    peer.container.remove();
    peer.collaboration.clear();
    peer.page.doc.destroy();
  }
  useVault.reset();
});

describe("PageCollaboration", () => {
  it("syncs encrypted awareness, cursor state, and late-join requestState handshakes", async () => {
    const { peerA, peerB, pageId } = await setupTwoPeers();
    const stopA = withPeerState(peerA, () => peerA.collaboration.activatePage(peerA.page));
    await expect.poll(() => peerA.sent.length).toBe(1);
    const awarenessA = peerA.collaboration.getAwareness(peerA.page);
    awarenessA.setLocalStateField("cursor", { anchor: { type: null }, head: { type: null } });

    const stopB = withPeerState(peerB, () => peerB.collaboration.activatePage(peerB.page));
    await expect.poll(() => peerB.sent.length).toBe(1);
    peerB.sent.length = 0;

    // Simulate late join subscription completion triggering requestState: true.
    withPeerState(peerB, () => peerB.collaboration.handleSubscribed(pageId));
    await expect.poll(() => peerB.sent.length).toBe(1);
    await relayAll(peerB, peerA);

    // Peer A immediately replies with its state (including cursor) because requestState was true.
    await expect.poll(() => peerA.sent.length).toBeGreaterThanOrEqual(1);
    await relayAll(peerA, peerB);

    await expect.poll(() => peerA.latest.hasRemotePeers).toBe(true);
    await expect.poll(() => peerB.latest.hasRemotePeers).toBe(true);

    // Verify each peer's presence under its own vault identity (both share the global useVault store in-process).
    useVault.setState(peerA.vaultState);
    await expect
      .poll(() => peerA.latest.collaborators.map((entry) => entry.displayName))
      .toStrictEqual(["Alice", "Bob"]);
    useVault.setState(peerB.vaultState);
    await expect
      .poll(() => peerB.latest.collaborators.map((entry) => entry.displayName))
      .toStrictEqual(["Bob", "Alice"]);
    expect(peerB.latest.collaborators[1].color).toBe(pickCollaboratorColor(peerA.userId));

    const peerBStates: ReadonlyMap<number, unknown> = peerB.collaboration
      .getAwareness(peerB.page)
      .getStates();
    expect(peerBStates.get(awarenessA.clientID)).toStrictEqual({
      user: {
        userId: peerA.userId,
        name: "Alice",
        color: pickCollaboratorColor(peerA.userId),
      },
      cursor: { anchor: { type: null }, head: { type: null } },
    });

    // Leaving broadcasts encrypted null state removal.
    peerB.sent.length = 0;
    withPeerState(peerB, () => stopB());
    await expect.poll(() => peerB.sent.length).toBe(1);
    await relayAll(peerB, peerA);
    await expect.poll(() => peerA.latest.hasRemotePeers).toBe(false);
    expect(peerA.latest.collaborators).toHaveLength(1);

    withPeerState(peerA, () => stopA());
    expect(peerA.latest.hasRemotePeers).toBe(false);
  });

  it("drops spoofed clientIDs, retired keyVersions, and AAD-mismatched envelopes", async () => {
    const { peerA, peerB, workspace, keyVersion, pageId, sharedKeys, bundle } =
      await setupTwoPeers();
    const peerC = await createPeer({
      userId: crypto.randomUUID(),
      displayName: "Mallory",
      sharedKeys,
      sharedWorkspace: workspace,
      pageId,
      bundle,
    });

    withPeerState(peerA, () => peerA.collaboration.activatePage(peerA.page));
    withPeerState(peerB, () => peerB.collaboration.activatePage(peerB.page));
    await expect.poll(() => peerB.sent.length).toBe(1);
    await relayAll(peerB, peerA);
    await expect.poll(() => peerA.latest.hasRemotePeers).toBe(true);

    const bobClientId = peerB.collaboration.getAwareness(peerB.page).clientID;
    const aliceClientId = peerA.collaboration.getAwareness(peerA.page).clientID;

    // 1. Mallory tries to overwrite Bob's clientID.
    const spoofBobDoc = new Y.Doc();
    spoofBobDoc.clientID = bobClientId;
    const spoofBobAwareness = new Awareness(spoofBobDoc);
    spoofBobAwareness.setLocalState({ user: { name: "EvilBob", color: "#000000" } });
    const spoofBobEnvelope = await encryptPageAwareness(
      sharedKeys,
      { vaultId: workspace.id, pageId, senderId: peerC.userId, keyVersion },
      { update: encodeAwarenessUpdate(spoofBobAwareness, [bobClientId]) },
    );
    await withPeerState(peerA, () =>
      peerA.collaboration.receiveAwareness({
        type: "awareness",
        pageId,
        senderId: peerC.userId,
        keyVersion,
        envelope: spoofBobEnvelope,
      }),
    );

    // 2. Mallory tries to overwrite Alice's own local clientID.
    const spoofAliceDoc = new Y.Doc();
    spoofAliceDoc.clientID = aliceClientId;
    const spoofAliceAwareness = new Awareness(spoofAliceDoc);
    spoofAliceAwareness.setLocalState({ user: { name: "EvilAlice", color: "#000000" } });
    const spoofAliceEnvelope = await encryptPageAwareness(
      sharedKeys,
      { vaultId: workspace.id, pageId, senderId: peerC.userId, keyVersion },
      { update: encodeAwarenessUpdate(spoofAliceAwareness, [aliceClientId]) },
    );
    await withPeerState(peerA, () =>
      peerA.collaboration.receiveAwareness({
        type: "awareness",
        pageId,
        senderId: peerC.userId,
        keyVersion,
        envelope: spoofAliceEnvelope,
      }),
    );

    // 3. Retired keyVersion & tampered senderId are dropped.
    await withPeerState(peerA, () =>
      peerA.collaboration.receiveAwareness({
        type: "awareness",
        pageId,
        senderId: peerC.userId,
        keyVersion: keyVersion + 1,
        envelope: spoofBobEnvelope,
      }),
    );
    await withPeerState(peerA, () =>
      peerA.collaboration.receiveAwareness({
        type: "awareness",
        pageId,
        senderId: peerB.userId,
        keyVersion,
        envelope: spoofBobEnvelope,
      }),
    );

    expect(peerA.latest.collaborators.map((entry) => entry.displayName)).toStrictEqual([
      "Alice",
      "Bob",
    ]);
    spoofBobAwareness.destroy();
    spoofBobDoc.destroy();
    spoofAliceAwareness.destroy();
    spoofAliceDoc.destroy();

    // clear() resets presence cleanly.
    peerA.collaboration.clear();
    await expect.poll(() => peerA.latest.hasRemotePeers).toBe(false);
    expect(peerA.latest.collaborators).toStrictEqual([]);
  });

  it("preserves the same Awareness instance across StrictMode double-activation and restores local state", async () => {
    const { peerA, peerB } = await setupTwoPeers();
    const initialAwareness = peerA.collaboration.getAwareness(peerA.page);
    const stop1 = withPeerState(peerA, () => peerA.collaboration.activatePage(peerA.page));
    await expect.poll(() => peerA.sent.length).toBe(1);
    withPeerState(peerA, () => stop1());
    expect(initialAwareness.getLocalState()).toBeNull();

    const stop2 = withPeerState(peerA, () => peerA.collaboration.activatePage(peerA.page));
    expect(peerA.collaboration.getAwareness(peerA.page)).toBe(initialAwareness);
    expect(initialAwareness.getLocalState()).toStrictEqual({
      user: {
        userId: peerA.userId,
        name: "Alice",
        color: pickCollaboratorColor(peerA.userId),
      },
    });

    withPeerState(peerB, () => peerB.collaboration.activatePage(peerB.page));
    await expect.poll(() => peerB.sent.length).toBe(1);
    await relayAll(peerB, peerA);

    await expect.poll(() => peerA.latest.hasRemotePeers).toBe(true);
    expect(
      initialAwareness.getStates().get(peerB.collaboration.getAwareness(peerB.page).clientID),
    ).toStrictEqual({
      user: {
        userId: peerB.userId,
        name: "Bob",
        color: pickCollaboratorColor(peerB.userId),
      },
    });
    withPeerState(peerA, () => stop2());
  });

  it("shows 自分 locally and メンバー remotely when accountDisplayName is unset", async () => {
    const { workspace, pageId, sharedKeys, bundle } = await setupTwoPeers();
    const unnamed = await createPeer({
      userId: workspace.ownerId,
      displayName: undefined,
      sharedKeys,
      sharedWorkspace: workspace,
      pageId,
      bundle,
    });
    const observer = await createPeer({
      userId: crypto.randomUUID(),
      displayName: "Bob",
      sharedKeys,
      sharedWorkspace: workspace,
      pageId,
      bundle,
    });

    withPeerState(unnamed, () => unnamed.collaboration.activatePage(unnamed.page));
    await expect.poll(() => unnamed.sent.length).toBe(1);
    withPeerState(observer, () => observer.collaboration.activatePage(observer.page));
    await relayAll(unnamed, observer);

    useVault.setState(unnamed.vaultState);
    await expect
      .poll(() => unnamed.latest.collaborators)
      .toStrictEqual([
        expect.objectContaining({ userId: unnamed.userId, displayName: "自分", isSelf: true }),
      ]);
    useVault.setState(observer.vaultState);
    await expect
      .poll(() => observer.latest.collaborators)
      .toStrictEqual([
        expect.objectContaining({ userId: observer.userId, displayName: "Bob", isSelf: true }),
        expect.objectContaining({
          userId: unnamed.userId,
          displayName: "メンバー",
          isSelf: false,
        }),
      ]);
  });
});
