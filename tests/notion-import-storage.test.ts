import { zipSync, strToU8 } from "fflate";
import * as v from "valibot";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { prepareNotionImport } from "@/application/notion-import/notion-import.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  activeStore,
  closeAccountStore,
  createLocalVault,
  generateRecoveryKey,
  importNotion,
  lockVault,
  openVault,
  useVault,
  attachmentUrl,
} from "@/application/vault.client";
import { recordSchema } from "../packages/shared/src/index";
import { deleteAllAccountStores } from "../packages/storage/src/index";
import { VirtualPasskeyAuthenticator } from "./fixtures/local-passkey";
import { notionZip, png } from "./fixtures/notion-export";
import { requireValue } from "./fixtures/required";
const authenticator = new VirtualPasskeyAuthenticator();
vi.mock("@simplewebauthn/browser", () => ({
  startRegistration: vi.fn((input: Parameters<typeof authenticator.registerInput>[0]) =>
    authenticator.registerInput(input),
  ),
  startAuthentication: vi.fn((input: Parameters<typeof authenticator.authenticateInput>[0]) =>
    authenticator.authenticateInput(input),
  ),
}));
const currentDb = () => requireValue(activeStore());
const file = (bytes: Uint8Array, name = "notion.zip") => new File([new Uint8Array(bytes)], name);
beforeEach(async () => {
  await deleteAllAccountStores();
});
afterEach(async () => {
  if (useVault.getState().phase === "open") await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset();
});
it("stores only encrypted pages and files atomically and can retry after a failed transaction", async () => {
  const recoveryKey = generateRecoveryKey();
  await createLocalVault(recoveryKey);
  const before = await currentDb().items.count();
  const beforeQueue = await currentDb().queue.toArray();
  const beforeRevisions = await currentDb().revisions.toArray();
  const failing = await prepareNotionImport(file(notionZip()));
  failing.pages[1].id = useVault.getState().items[0].id;
  await expect(importNotion(failing)).rejects.toThrow(
    expect.objectContaining({
      name: "BulkError",
      message: expect.stringContaining("ConstraintError") as unknown,
    }),
  );
  expect(await currentDb().items.count()).toBe(before);
  expect(await currentDb().attachments.count()).toBe(0);
  expect(await currentDb().queue.toArray()).toStrictEqual(beforeQueue);
  expect(await currentDb().revisions.toArray()).toStrictEqual(beforeRevisions);
  expect(useVault.getState().items).toHaveLength(before);
  await lockVault();
  await openVault(recoveryKey);
  const data = await prepareNotionImport(file(notionZip()));
  await importNotion(data);
  expect(await currentDb().items.count()).toBe(before + 4);
  expect(await currentDb().attachments.count()).toBe(2);
  const persisted = JSON.stringify([
    await currentDb().items.toArray(),
    await currentDb().queue.toArray(),
    await currentDb().attachments.toArray(),
  ]);
  expect(persisted).not.toContain("移行テストの本文");
  expect(persisted).not.toContain("Notion attachment test");
  expect(persisted).not.toContain("manual.pdf");
  const child = requireValue(useVault.getState().items.find((page) => page.title === "子ページ"));
  const image = child.blocks.find((block) => v.parse(recordSchema, block).type === "image");
  const url = await attachmentUrl(
    v.parse(v.string(), v.parse(recordSchema, v.parse(recordSchema, image).props).url),
  );
  expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toStrictEqual(png);
  URL.revokeObjectURL(url);
  await lockVault();
  await expect(importNotion(await prepareNotionImport(file(notionZip())))).rejects.toThrow(
    "ロック",
  );
});

it("keeps a committed import visible when counting pending changes fails", async () => {
  const key = generateRecoveryKey();
  await createLocalVault(key);
  const db = currentDb();
  const counts = () =>
    Promise.all([
      currentDb().items.count(),
      currentDb().revisions.count(),
      currentDb().queue.count(),
      currentDb().attachments.count(),
    ]);
  const [items, revisions, queued] = await counts();
  const data = await prepareNotionImport(file(notionZip()));
  const expected = [items + 4, revisions + 4, queued + 4, 2];
  const gate = Promise.withResolvers<number>();
  const count = vi.spyOn(db, "pendingCount").mockReturnValueOnce(gate.promise);
  useVault.setState({ pending: 0 });
  const saving = importNotion(data);
  try {
    await expect.poll(() => count.mock.calls.length).toBe(1);
    expect(useVault.getState().pending).toBeGreaterThan(0);
  } finally {
    gate.reject(new Error("count failed"));
    await saving;
  }
  expect(useVault.getState().selected).toBe(data.pages[0].id);
  expect(useVault.getState().items).toHaveLength(items + 4);
  expect(useVault.getState().pending).toBeGreaterThan(0);
  expect(await counts()).toStrictEqual(expected);
  await lockVault();
  await openVault(key);
  expect(useVault.getState().items).toHaveLength(items + 4);
  expect(useVault.getState().pending).toBe(queued + 6);
  expect(await counts()).toStrictEqual(expected);
});

it("recovers the committed list from storage if updating the in-memory view fails", async () => {
  await createLocalVault(generateRecoveryKey());
  const data = await prepareNotionImport(file(notionZip()));
  const cache = vi.spyOn(runtime.loadedPages, "set").mockImplementationOnce(() => {
    throw new Error("cache unavailable");
  });
  try {
    await importNotion(data);
    for (const page of data.pages) {
      expect(useVault.getState().items.filter((item) => item.id === page.id)).toHaveLength(1);
    }
    expect(useVault.getState().pending).toBe(await currentDb().pendingCount());
  } finally {
    cache.mockRestore();
  }
});

it("restores encrypted Markdown folder pages, tags and wiki references after unlocking", async () => {
  const key = generateRecoveryKey();
  await createLocalVault(key);
  const data = await prepareNotionImport(
    file(
      zipSync({
        "private-folder/Source.md": strToU8(
          "---\ntags: [private-tag]\n---\n[[Target]]\n\n![[pic.png]]",
        ),
        "Target.md": strToU8("body"),
        "pic.png": png,
      }),
    ),
  );
  const [source, target, folder] = data.pages;
  await importNotion(data);
  await lockVault();
  const stored = JSON.stringify(await currentDb().items.toArray());
  expect(stored).not.toContain("private-tag");
  expect(stored).not.toContain("private-folder");
  await openVault(key);
  const restored = requireValue(useVault.getState().items.find((item) => item.id === source.id));
  expect(restored).toMatchObject({ tags: ["private-tag"], parentId: folder.id });
  expect(JSON.stringify(restored.blocks)).toContain("#page=" + target.id);
  expect(JSON.stringify(restored.blocks)).toContain("veylo-file:");
});
