import * as v from "valibot";
import { snapshotAttachment, pageDocument, useVault } from "@/application/vault.client";
import { api } from "@veylo/api-client";
import { encryptShare } from "@veylo/crypto";
import { isRecord } from "@veylo/shared";
import { readPage } from "./page-crdt.client";
import { stripUnapprovedSuggestionsFromBlocks } from "./page-suggestions";

export const snapshotSchema = v.object({
  title: v.string(),
  blocks: v.array(v.unknown()),
  files: v.array(
    v.object({
      type: v.picklist([
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
        "application/octet-stream",
      ]),
      data: v.string(),
    }),
  ),
});

// Never resolve a page mention against the recipient's local workspace.
export function shareBlocks(blocks: unknown[], file: (ref: string) => string): unknown[] {
  const sanitized = stripUnapprovedSuggestionsFromBlocks(blocks);
  const json = JSON.stringify(sanitized, (key, value: unknown) => {
    if (isRecord(value) && value.type === "pageMention") {
      return { type: "text", text: "[ページ参照]", styles: {} };
    }
    if (key === "url") return typeof value === "string" && value ? file(value) : "";
    if (key === "href" && (typeof value !== "string" || !/^https?:\/\//i.test(value))) return "";
    return value;
  });
  return v.parse(v.array(v.unknown()), JSON.parse(json));
}

export class ExternalFileError extends Error {}

export async function publishShare(vaultId: string, pageId: string, expiresAt: number | null) {
  const page = pageDocument(pageId);
  const { title, blocks } = readPage(page);
  const refs = new Map<string, string>();
  const body = shareBlocks(blocks, (ref) => {
    if (!ref.startsWith("veylo-file:")) throw new ExternalFileError();
    const name = refs.get(ref) ?? `file-${refs.size}`;
    refs.set(ref, name);
    return name;
  });
  const files = [];
  let size = 0;
  for (const ref of refs.keys()) {
    const file = await snapshotAttachment(ref, vaultId);
    size += file.data.length;
    if (size > 4 * 1024 * 1024) throw new RangeError();
    files.push(file);
  }
  const { id, fragment, envelope } = await encryptShare({ title, blocks: body, files });
  if (envelope.data.length > 1_090_000) throw new RangeError();
  const state = useVault.getState();
  if (state.phase !== "open" || state.workspaceId !== vaultId || pageDocument(pageId) !== page) {
    throw new Error("ページが変更されました");
  }
  await api.v1.shares.create({ id, vaultId, pageId, envelope, expiresAt });
  return { id, url: `${location.origin}/s/${id}#${fragment}` };
}
