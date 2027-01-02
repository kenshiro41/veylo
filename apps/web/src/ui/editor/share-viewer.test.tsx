import { afterEach, expect, it, vi } from "vite-plus/test";
import { encryptShare } from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import { showShare } from "./share-viewer.client";

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("decrypts and renders a shared note with embedded attachments and cleans up on pagehide", async () => {
  const snapshot = {
    title: "共有テストメモ",
    blocks: [
      { type: "paragraph", content: [{ type: "text", text: "共有本文テキスト", styles: {} }] },
      { type: "image", props: { url: "file-0", name: "share.png", alt: "共有画像の説明" } },
    ],
    files: [{ type: "image/png", data: "AQID" }],
  };
  const { id, fragment, envelope } = await encryptShare(snapshot);
  const fetch = vi.fn(async () => Response.json({ envelope }));
  vi.stubGlobal("fetch", fetch);
  const revokeSpy = vi.spyOn(URL, "revokeObjectURL");

  await showShare(id, fragment);
  await vi.waitFor(() => {
    expect(document.body.querySelector("h1")?.textContent).toBe("共有テストメモ");
  });
  expect(document.body.textContent).toContain("Veylo · 共有ページ（閲覧のみ）");
  expect(document.body.textContent).toContain("共有本文テキスト");
  await vi.waitFor(() => {
    expect(document.body.querySelector("img.bn-visual-media")?.getAttribute("alt")).toBe(
      "共有画像の説明",
    );
  });

  window.dispatchEvent(new Event("pagehide"));
  expect(revokeSpy).toHaveBeenCalledTimes(1);
});

it("offers retry on transport errors and succeeds after retrying", async () => {
  const { id, fragment, envelope } = await encryptShare({
    title: "再試行で開いたメモ",
    blocks: [],
    files: [],
  });
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("network down"))
    .mockResolvedValueOnce(Response.json({ envelope }));
  vi.stubGlobal("fetch", fetch);

  await showShare(id, fragment);
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("通信エラーが発生しました");
  });
  const retryButton = requireValue(
    [...document.body.querySelectorAll("button")].find((b) => b.textContent === "再試行"),
  );
  retryButton.click();
  await vi.waitFor(() => {
    expect(document.body.querySelector("h1")?.textContent).toBe("再試行で開いたメモ");
  });
});

it("shows a non-retryable error when decryption fails or blocks contain unknown types", async () => {
  const { id, envelope } = await encryptShare({
    title: "不正キー",
    blocks: [],
    files: [],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ envelope })),
  );

  await showShare(id, "invalid-fragment");
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("共有ページを開けません");
  });
  expect([...document.body.querySelectorAll("button")]).toHaveLength(0);

  window.dispatchEvent(new Event("pagehide"));
  document.body.replaceChildren();

  const bad = await encryptShare({
    title: "未知ブロック",
    blocks: [{ type: "unknownBlockType" }],
    files: [],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ envelope: bad.envelope })),
  );
  await showShare(bad.id, bad.fragment);
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("共有ページを開けません");
  });
});
