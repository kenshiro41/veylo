import * as v from "valibot";
import { recordSchema } from "../packages/shared/src/index";
import { zipSync, strToU8 } from "fflate";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { prepareNotionImport } from "@/application/notion-import/notion-import.client";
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
it("rejects malformed CSV without importing any pages", async () => {
  await expect(
    prepareNotionImport(file(strToU8('名前,説明\n"閉じない'), "database.csv")),
  ).rejects.toThrow("引用符");
  expect(activeStore()).toBeNull();
});
it("rejects excess pages and attachments before saving anything", async () => {
  const pages = Object.fromEntries(
    Array.from({ length: 1001 }, (_, i) => [`${i}.md`, strToU8("page")]),
  );
  await expect(prepareNotionImport(file(zipSync(pages)))).rejects.toThrow("1000件");
  const assets = Object.fromEntries(
    Array.from({ length: 1001 }, (_, i) => [`${i}.bin`, new Uint8Array()]),
  );
  await expect(
    prepareNotionImport(file(zipSync({ "page.md": strToU8("page"), ...assets }))),
  ).rejects.toThrow("添付ファイルは1回に1000件");
  expect(activeStore()).toBeNull();
});
it("stores only encrypted pages and files atomically and can retry after a failed transaction", async () => {
  const recoveryKey = generateRecoveryKey();
  await createLocalVault(recoveryKey);
  const before = await currentDb().items.count();
  const beforeQueue = await currentDb().queue.toArray();
  const beforeRevisions = await currentDb().revisions.toArray();
  const failing = await prepareNotionImport(file(notionZip()));
  failing.pages[1].id = useVault.getState().items[0].id;
  await expect(importNotion(failing)).rejects.toThrow();
  expect(await currentDb().items.count()).toBe(before);
  expect(await currentDb().attachments.count()).toBe(0);
  expect(await currentDb().queue.toArray()).toEqual(beforeQueue);
  expect(await currentDb().revisions.toArray()).toEqual(beforeRevisions);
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
  expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toEqual(png);
  URL.revokeObjectURL(url);
  await lockVault();
  await expect(importNotion(await prepareNotionImport(file(notionZip())))).rejects.toThrow(
    "ロック",
  );
});
