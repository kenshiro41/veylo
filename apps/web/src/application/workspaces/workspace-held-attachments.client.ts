import {
  findRegisteredAttachment,
  recoverRegisteredAttachment,
} from "@/application/attachments/registered-attachment.client";
import { type Item } from "@veylo/core";
import { decryptAttachment, encryptAttachment, type Unlocked } from "@veylo/crypto";
import { type Attachment } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export type HeldAttachmentRow = { id: string; asset: Attachment; uploaded: number };
type AttachmentDestination = { id: string; keyVersion: number; key: CryptoKey };
const attachmentLinks = /(?:veylo-file:|#file=)([0-9a-f-]{36})/g;

function attachmentIds(items: Item[]) {
  return new Set(
    items.flatMap((item) => [...JSON.stringify(item).matchAll(attachmentLinks)].map((m) => m[1])),
  );
}

async function copyAttachment(
  keys: Unlocked,
  source: Attachment,
  destination: AttachmentDestination,
  id?: string,
) {
  const bytes = await decryptAttachment(keys, source);
  try {
    const asset = await encryptAttachment(
      destination.key,
      destination.id,
      destination.keyVersion,
      bytes,
      id,
    );
    return { id: asset.id, asset, uploaded: 0 };
  } finally {
    bytes.fill(0);
  }
}

export async function copyHeldAssetsToPersonal(params: {
  store: LocalStore;
  keys: Unlocked;
  sourceId: string;
  attachments: HeldAttachmentRow[];
  items: Item[];
  destination: AttachmentDestination;
}) {
  const { store, keys, sourceId, attachments, items, destination } = params;
  const checked = [...attachments];
  const sources = new Map(attachments.map((row) => [row.id, row.asset]));
  for (const id of attachmentIds(items)) {
    if (sources.has(id)) continue;
    const cached = await store.attachments.get(id);
    const asset = cached?.asset ?? (await findRegisteredAttachment(id));
    if (!asset || asset.id !== id || asset.vaultId !== sourceId) {
      throw new Error("参照されている添付を取得できません。元の下書きは保持されています");
    }
    sources.set(id, asset);
    if (cached) checked.push(cached);
  }
  const replacements = new Map<string, string>();
  const rows: HeldAttachmentRow[] = [];
  for (const [id, asset] of sources) {
    const copy = await copyAttachment(keys, asset, destination);
    rows.push(copy);
    replacements.set(id, copy.id);
  }
  return { replacements, rows, checked };
}

export async function prepareHeldAssetsForPublish(
  keys: Unlocked,
  attachments: HeldAttachmentRow[],
  destination: AttachmentDestination,
) {
  const updated: HeldAttachmentRow[] = [];
  for (const row of attachments) {
    const registered = await recoverRegisteredAttachment(keys, row, destination.keyVersion);
    updated.push(
      registered
        ? { ...row, asset: registered, uploaded: 1 }
        : await copyAttachment(keys, row.asset, destination, row.id),
    );
  }
  return updated;
}
