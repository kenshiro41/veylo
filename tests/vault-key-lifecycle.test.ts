import { expect, it, vi } from "vite-plus/test";
import {
  report,
  attachmentUrl,
  backup,
  closeAccountStore,
  conflicts,
  switchWorkspace,
  createLocalVault,
  generateRecoveryKey,
  history,
  lockVault,
  openVault,
  restore,
  rotate,
  save,
  updatePage,
  syncNow,
  uploadAttachment,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import { newWorkspace } from "../packages/crypto/src/index";
import { deleteAllAccountStores } from "../packages/storage/src/index";
import { VirtualPasskeyAuthenticator } from "./fixtures/local-passkey";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, registerFixtureHooks, initial, mockApi } from "./vault.fixture";
const authenticator = new VirtualPasskeyAuthenticator();
vi.mock("@simplewebauthn/browser", () => ({
  startRegistration: vi.fn((input: Parameters<typeof authenticator.registerInput>[0]) =>
    authenticator.registerInput(input),
  ),
  startAuthentication: vi.fn((input: Parameters<typeof authenticator.authenticateInput>[0]) =>
    authenticator.authenticateInput(input),
  ),
}));
registerFixtureHooks();
async function resetToFreshSetup() {
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
}

async function prepareInterruptTarget(
  operation: "unlock" | "restore" | "create" | "rotate",
  item: ReturnType<typeof createItem>,
) {
  let recovery = initial.recoveryKey;
  if (operation === "rotate") {
    await resetToFreshSetup();
    recovery = generateRecoveryKey();
    await createLocalVault(recovery);
  }
  await save(item);
  if (operation === "create") {
    await resetToFreshSetup();
    return () => createLocalVault(generateRecoveryKey());
  }
  if (operation === "restore") {
    const text = await backup(recovery);
    await lockVault();
    return () => restore(text, recovery);
  }
  if (operation === "unlock") {
    await lockVault();
    return () => openVault(recovery);
  }
  const vaultId = requireValue((await currentDb().bundle())?.vaults[0]).id;
  return () => rotate(vaultId, recovery);
}

it.each(["unlock", "restore", "create", "rotate"] as const)(
  "does not reopen when locking interrupts %s",
  async (operation) => {
    const item = createItem();
    const start = await prepareInterruptTarget(operation, item);
    let release!: () => void;
    const candidateBlocked = new Promise<void>((candidateResolve) => {
      release = candidateResolve;
    });
    const importKey = crypto.subtle.importKey.bind(crypto.subtle);
    const importing = vi
      .spyOn(crypto.subtle, "importKey")
      .mockImplementationOnce(async (...args) => {
        const key = await importKey(...args);
        await candidateBlocked;
        return key;
      });
    const pending = start();
    const outcome = pending.then(
      () => {
        return;
      },
      (error: unknown) => error,
    );
    try {
      await expect.poll(() => importing.mock.calls.length).toBe(1);
      await lockVault();
    } finally {
      release();
      await outcome;
      importing.mockRestore();
    }
    expect(await outcome).toBeInstanceOf(Error);
    expect(useVault.getState()).toMatchObject({
      phase: operation === "create" ? "setup" : "locked",
      items: [],
      workspaces: [],
    });
    await expect(save(item)).rejects.toThrow("ロック");
    await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
      expect(lock).not.toBeNull();
    });
    if (operation === "unlock" || operation === "restore") {
      await openVault(initial.recoveryKey);
      expect(useVault.getState().items.some((entry) => entry.id === item.id)).toBe(true);
    }
  },
);
it.each(["history", "conflicts"] as const)(
  "does not return decrypted %s after locking during decryption",
  async (operation) => {
    const item = createItem();
    await save(item);
    const encrypted = requireValue(await currentDb().items.get(item.id)).item;
    await currentDb().conflicts.put({
      id: item.id,
      local: encrypted,
      remote: encrypted,
      version: 1,
    });
    let release!: () => void;
    const candidateBlocked2 = new Promise<void>((candidateResolve2) => {
      release = candidateResolve2;
    });
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let stopped = false;
    let decryptions = 0;
    const decrypting = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      const bytes = await decrypt(...args);
      if (++decryptions === (operation === "history" ? 2 : 4)) {
        stopped = true;
        await candidateBlocked2;
      }
      return bytes;
    });
    const result = (operation === "history" ? history(item.id) : conflicts()).then(
      () => {
        return;
      },
      (error: unknown) => error,
    );
    try {
      await expect.poll(() => stopped).toBe(true);
      await lockVault();
    } finally {
      release();
      await result;
      decrypting.mockRestore();
    }
    expect(await result).toBeInstanceOf(Error);
    await openVault(initial.recoveryKey);
    expect((await history(item.id)).items[0].item).toEqual(item);
  },
);
it("keeps a new unlock open when an interrupted unlock finishes later", async () => {
  const item = createItem();
  await save(item);
  await lockVault();
  let release!: () => void;
  const candidateBlocked3 = new Promise<void>((candidateResolve3) => {
    release = candidateResolve3;
  });
  const read = currentDb().itemsByVault.bind(currentDb());
  const reading = vi.spyOn(currentDb(), "itemsByVault").mockImplementationOnce((vaultId) =>
    read(vaultId).then(async (rows) => {
      await candidateBlocked3;
      return rows;
    }),
  );
  const result = openVault(initial.recoveryKey).then(
    () => {
      return;
    },
    (error: unknown) => error,
  );
  try {
    await expect.poll(() => reading.mock.calls.length).toBe(1);
    await lockVault();
    await openVault(initial.recoveryKey);
  } finally {
    release();
    await result;
    reading.mockRestore();
  }
  expect(await result).toBeInstanceOf(Error);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
  expect((await history(item.id)).items[0].item).toEqual(item);
});
it("waits for an in-flight lockVault before reacquiring the editor lock on immediate reopen", async () => {
  const item = createItem();
  await save(item);
  let finishWrite!: () => void;
  const writeBlocked = new Promise<void>((resolve) => {
    finishWrite = resolve;
  });
  const storeSave = currentDb().save.bind(currentDb());
  const saving = vi.spyOn(currentDb(), "save").mockImplementationOnce(async (encrypted) => {
    await writeBlocked;
    return storeSave(encrypted);
  });
  const pendingSave = save({ ...item, title: "Pending before lock" });
  await expect.poll(() => saving.mock.calls.length).toBe(1);
  const locking = lockVault();
  const reopening = openVault(initial.recoveryKey);
  try {
    finishWrite();
    await Promise.all([pendingSave, locking, reopening]);
  } finally {
    saving.mockRestore();
  }
  expect(useVault.getState()).toMatchObject({ phase: "open" });
  expect(useVault.getState().items.some((entry) => entry.title === "Pending before lock")).toBe(
    true,
  );
  await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
    expect(lock).toBeNull();
  });
});
it("handles concurrent openVault calls in a single tab without breaking the unlocked vault or lock", async () => {
  const item = createItem();
  await save(item);
  await lockVault();
  await Promise.all([openVault(initial.recoveryKey), openVault(initial.recoveryKey)]);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
  await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
    expect(lock).toBeNull();
  });
  await lockVault();
  await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
    expect(lock).not.toBeNull();
  });
});
it("clears keys and transitions to locked synchronously when no writes are pending", async () => {
  const item = createItem();
  await save(item);
  const locking = lockVault(false, false);
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [] });
  await locking;
  await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
    expect(lock).not.toBeNull();
  });
});
it("revokes decrypted attachment URLs when locking", async () => {
  const item = createItem();
  const attachment = await uploadAttachment(new File(["private bytes"], "file"), item);
  const url = await attachmentUrl(attachment);
  expect(await (await fetch(url)).text()).toBe("private bytes");
  await lockVault();
  await expect(fetch(url)).rejects.toBeInstanceOf(TypeError);
  await expect(attachmentUrl(attachment)).rejects.toThrow();
  await openVault(initial.recoveryKey);
  const reopened = await attachmentUrl(attachment);
  expect(await (await fetch(reopened)).text()).toBe("private bytes");
});
it("locks other tabs without rebroadcasting their lock notifications", async () => {
  const peer = new BroadcastChannel("veylo-vault");
  const message = vi.fn<(event: MessageEvent<unknown>) => void>();
  peer.addEventListener("message", message);
  try {
    const tellPeer = peer.postMessage.bind(peer);
    tellPeer("lock");
    await expect.poll(() => useVault.getState().phase).toBe("locked");
    await new Promise((candidateResolve4) => setTimeout(candidateResolve4, 0));
    expect(message).not.toHaveBeenCalled();
    await openVault(initial.recoveryKey);
    await lockVault();
    await expect.poll(() => message.mock.calls.length).toBe(1);
    expect(message.mock.calls[0][0].data).toBe("lock");
  } finally {
    peer.close();
  }
});
it("combines rapid partial edits and editor flushes without reverting other fields", async () => {
  const item = createItem();
  await save(item);
  const title = updatePage(item.id, { title: "Latest title" });
  const favorite = updatePage(item.id, (current) => ({ favorite: !current.favorite }));
  const body = updatePage(item.id, { blocks: [{ type: "paragraph", content: "Latest body" }] });
  await Promise.all([title, favorite, body]);
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items[0]).toMatchObject({
    title: "Latest title",
    favorite: true,
    blocks: [{ content: "Latest body" }],
  });
  await expect(updatePage(crypto.randomUUID(), { title: "Missing" })).rejects.toThrow(
    "見つかりません",
  );
  await lockVault();
  await expect(updatePage(item.id, { title: "Locked" })).rejects.toThrow("ロック");
});
it("does not retain shared keys when locking during a background key import", async () => {
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const item = createItem();
  await save(item);
  mockApi((path, body) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    if (body) return { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
    return { events: [], cursor: 0, more: false };
  });
  useVault.setState({ session: testSession() });
  let release!: () => void;
  const candidateBlocked4 = new Promise<void>((candidateResolve5) => {
    release = candidateResolve5;
  });
  const importKey = crypto.subtle.importKey.bind(crypto.subtle);
  const importing = vi.spyOn(crypto.subtle, "importKey").mockImplementationOnce(async (...args) => {
    const key = await importKey(...args);
    await candidateBlocked4;
    return key;
  });
  const syncing = expect(syncNow()).rejects.toThrow("ロック");
  try {
    await expect.poll(() => importing.mock.calls.length).toBe(1);
    await lockVault();
  } finally {
    release();
    await syncing;
    importing.mockRestore();
  }
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], workspaces: [] });
  await expect(history(item.id)).rejects.toThrow("鍵の更新");
  await openVault(initial.recoveryKey);
  expect((await history(item.id)).items[0].item).toEqual(item);
});
it("joins overlapping syncs and waits for changes requested during the first pass", async () => {
  let release!: () => void;
  const candidateBlocked5 = new Promise<void>((candidateResolve6) => {
    release = candidateResolve6;
  });
  let pulls = 0;
  const fetch = mockApi(async (path) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    pulls++;
    await candidateBlocked5;
    return { events: [], cursor: 0, more: false };
  });
  useVault.setState({ session: testSession() });
  const first = syncNow();
  await expect.poll(() => pulls).toBe(1);
  let finished = false;
  const second = syncNow().then(() => {
    return (finished = true);
  });
  await new Promise((candidateResolve7) => setTimeout(candidateResolve7, 0));
  expect(finished).toBe(false);
  release();
  await Promise.all([first, second]);
  expect(pulls).toBe(2);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/keys")).toHaveLength(2);
  expect(useVault.getState().syncStatus).toBe("同期済み");
});
it("propagates a shared sync failure to every caller and allows the next retry", async () => {
  let reject!: (error: Error) => void;
  const response = new Promise<Response>((_resolve, fail) => {
    reject = fail;
  });
  const fetch = vi.fn().mockReturnValue(response);
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  const first = syncNow();
  await expect.poll(() => fetch.mock.calls.length).toBe(1);
  const second = syncNow();
  const results = Promise.allSettled([first, second]);
  reject(new TypeError("offline"));
  expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(useVault.getState().syncStatus).toBe("同期を再試行します");
  mockApi((path) =>
    path === "/api/keys"
      ? { bundle: initial.bundle, version: 1 }
      : { events: [], cursor: 0, more: false },
  );
  await syncNow();
  expect(useVault.getState().syncStatus).toBe("同期済み");
});
it("waits for synchronization requested while the previous result is being published", async () => {
  let pulls = 0;
  mockApi((path) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    pulls++;
    return { events: [], cursor: 0, more: false };
  });
  useVault.setState({ session: testSession() });
  let requested = false;
  const unsubscribe = useVault.subscribe((state) => {
    if (!requested && state.syncStatus === "同期済み") {
      requested = true;
      syncNow().catch(report);
    }
  });
  try {
    await syncNow();
    expect(pulls).toBe(2);
  } finally {
    unsubscribe();
  }
});
