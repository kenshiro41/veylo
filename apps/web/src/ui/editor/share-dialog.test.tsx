import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import * as v from "valibot";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  publishShare,
  snapshotSchema,
  ExternalFileError,
} from "@/application/pages/share-snapshot.client";
import { decryptShare } from "@veylo/crypto";
import { envelopeSchema, idSchema, requireValue } from "@veylo/shared";
import { ShareAction } from "./share-dialog.client";

const fixture = vi.hoisted(() => {
  const vault = { kind: "notes", id: crypto.randomUUID() };
  const state = {
    session: { approved: true, userId: "user" },
    bundle: { id: "user", vaults: [vault] },
    workspaceId: vault.id,
    phase: "open",
  };
  return {
    state,
    page: { title: "発行時のタイトル", blocks: [] as unknown[] },
    file: vi.fn<() => Promise<{ type: string; data: string }>>(),
  };
});
vi.mock("@/application/vault.client", () => ({
  useVault: Object.assign(
    (select: (state: typeof fixture.state) => unknown) => select(fixture.state),
    { getState: () => fixture.state },
  ),
  pageDocument: () => fixture.page,
  snapshotAttachment: fixture.file,
}));
vi.mock("@/application/pages/page-crdt.client", () => ({ readPage: () => fixture.page }));

const vaultId = fixture.state.workspaceId;
const pageId = crypto.randomUUID();
afterEach(() => {
  vi.unstubAllGlobals();
  fixture.file.mockReset();
  fixture.page.blocks = [];
  fixture.state.phase = "open";
});

it("共有鍵を発行時だけ表示し、停止時にリンクを消去する", async () => {
  const image = { type: "image", props: { url: "veylo-file:private" } };
  fixture.page.blocks = [
    image,
    image,
    {
      type: "paragraph",
      content: [
        { type: "pageMention", props: { pageId: "private", fallbackTitle: "別ページ" } },
        { type: "link", href: "javascript:alert(1)" },
        { type: "link", href: "https://example.org/" },
      ],
    },
  ];
  const file = { type: "image/png", data: "AQID" };
  fixture.file.mockResolvedValue(file);
  let posted: unknown;
  const fetch = createShareDialogFetch((body) => {
    posted = body;
  });
  vi.stubGlobal("fetch", fetch);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<ShareAction pageId={pageId} />));
    requireValue(host.querySelector("button")).click();
    const button = (label: string) =>
      requireValue([...host.querySelectorAll("button")].find((b) => b.textContent === label));
    await vi.waitFor(() => expect(button("リンクを発行").disabled).toBe(false));
    button("リンクを発行").click();
    await vi.waitFor(() => expect(host.querySelector("input")).not.toBeNull());
    const link = new URL(requireValue(host.querySelector("input")).value);
    const { id, envelope } = v.parse(
      v.strictObject({
        id: idSchema,
        vaultId: idSchema,
        pageId: idSchema,
        expiresAt: v.number(),
        envelope: envelopeSchema,
      }),
      posted,
    );
    expect(link.pathname).toBe(`/s/${id}`);
    const snapshot = v.parse(snapshotSchema, await decryptShare(id, link.hash.slice(1), envelope));
    expect(snapshot.files).toStrictEqual([file]);
    expect(snapshot.title).toBe(fixture.page.title);
    expect(JSON.stringify(snapshot.blocks)).not.toMatch(/private|別ページ|javascript:/);
    expect(JSON.stringify(snapshot.blocks)).toContain("https://example.org/");
    button("共有を停止").click();
    await vi.waitFor(() => expect(host.querySelector("input")).toBeNull());
    expect(fetch).toHaveBeenCalledWith(
      `/api/shares/${id}`,
      expect.objectContaining({ method: "DELETE" }),
    );
  } finally {
    root.unmount();
    host.remove();
  }
});

it("外部画像の自動取得と、添付の処理中にロックされたメモの送信を防ぐ", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  fixture.page.blocks = [{ type: "image", props: { url: "https://example.org/tracker" } }];
  await expect(publishShare(vaultId, pageId, null)).rejects.toThrow(ExternalFileError);
  fixture.page.blocks = [{ type: "image", props: { url: "veylo-file:private" } }];
  fixture.file.mockImplementation(async () => {
    fixture.state.phase = "locked";
    return { type: "image/png", data: "AQID" };
  });
  await expect(publishShare(vaultId, pageId, null)).rejects.toThrow("ページが変更");
  expect(send).not.toHaveBeenCalled();
});

function createShareDialogFetch(onPost: (body: unknown) => void) {
  return vi.fn((_url: string, init: RequestInit) => {
    if (init.method === "POST") onPost(JSON.parse(v.parse(v.string(), init.body)));
    return Promise.resolve(Response.json({ shares: [] }));
  });
}
