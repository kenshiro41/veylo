import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Y from "yjs";
import {
  createAttachmentUrlPool,
  registerEditorUrlPool,
} from "@/application/attachments/attachment-url-pool.client";
import {
  loadPage,
  mergePage,
  prepareBody,
  readPage,
  snapshotPage,
  type PageDocument,
} from "@/application/pages/page-crdt.client";
import { shareBlocks } from "@/application/pages/share-snapshot.client";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { type VeyloEditor } from "@/ui/editor/editor-commands.client";
import { handleEditorLinkClick } from "@/ui/editor/editor-link-toolbar.client";
import { handleEditorPaste } from "@/ui/editor/editor-table-extension.client";
import { EditorView } from "@/ui/editor/editor.client";
import { PagePreview } from "@/ui/page-preview.client";
import { createItem } from "@veylo/core";
import {
  createBackup,
  decryptItem,
  encryptItem,
  generateRecoveryKey,
  itemKey,
  setupVault,
  verifyBackup,
} from "@veylo/crypto";

const TINY_PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQTX4NAAIkAXSaGkHUAAAAAElFTkSuQmCC",
  ),
  (ch) => ch.charCodeAt(0),
);

const UNTRUSTED_LINK_SCHEMES = [
  "javascript:window.__xss=1",
  "JaVaScRiPt:window.__xss=2",
  "java\tscript:window.__xss=3",
  "vbscript:msgbox(1)",
  "data:text/html,<script>window.__xss=4</script>",
  "blob:https://evil.invalid/00000000-0000-4000-8000-000000000000",
  "file:///etc/passwd",
] as const;

let container: HTMLDivElement;
let root: Root;

function createMountedCollaborativeEditor(
  page: PageDocument,
  options?: {
    readOnly?: boolean;
    resolveUrl?: (ref: string) => Promise<string>;
  },
) {
  prepareBody(page);
  const pool = createAttachmentUrlPool({
    resolveUrl:
      options?.resolveUrl ??
      (async () => URL.createObjectURL(new Blob([TINY_PNG_BYTES], { type: "image/png" }))),
    releaseUrl: (url) => URL.revokeObjectURL(url),
  });
  const editor: VeyloEditor = BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: page.doc.getXmlFragment("body"),
        user: { name: "検証端末", color: "#2563eb" },
      },
      schema: editorSchema,
      tables: EDITOR_TABLE_OPTIONS,
      dictionary: ja,
      domAttributes: { editor: { "aria-label": "ページ本文" } },
      links: { onClick: handleEditorLinkClick },
      pasteHandler: handleEditorPaste,
      resolveFileUrl: pool.resolve,
    }),
  );
  const unregisterPool = registerEditorUrlPool(editor, pool);
  flushSync(() => {
    root.render(
      createElement(EditorView, {
        editor,
        dark: false,
        readOnly: options?.readOnly ?? false,
      }),
    );
  });
  return {
    editor,
    cleanup: () => {
      unregisterPool();
      pool.release();
      flushSync(() => root.render(null));
      editor.unmount();
    },
  };
}

async function roundTripEncryptedPage(
  source: PageDocument,
  key: CryptoKey,
  vaultId: string,
): Promise<PageDocument> {
  const encrypted = await encryptItem(key, vaultId, 1, source.id, snapshotPage(source));
  const decrypted = await decryptItem(key, encrypted);
  return loadPage(decrypted, encrypted.revisionId, encrypted.deleted);
}

function collectUntrustedDomArtifacts(host: ParentNode) {
  return {
    scripts: host.querySelectorAll("script, iframe, object, embed, form, base, meta").length,
    eventHandlers: host.querySelectorAll(
      "[onclick], [onerror], [onload], [onmouseover], [onfocus], [srcdoc], [formaction]",
    ).length,
    externalResources: Array.from(host.querySelectorAll("img, video, audio, source"))
      .map((el) => el.getAttribute("src") ?? "")
      .filter((src) => src.length > 0 && !src.startsWith("blob:")),
  };
}

function getEvilResourceRequests(sinceTime: number): string[] {
  return performance
    .getEntriesByType("resource")
    .filter((entry) => entry.startTime >= sinceTime && entry.name.includes("evil.invalid"))
    .map((entry) => entry.name);
}

function buildPeerUntrustedBlocks(validFileUrl: string): (typeof editorSchema.PartialBlock)[] {
  const xssText = '<img src="https://evil.invalid/img" onerror="window.__xss=1"><script>1</script>';
  return [
    { type: "heading", props: { level: 1 }, content: xssText },
    { type: "tableOfContents" },
    ...UNTRUSTED_LINK_SCHEMES.map((href, index) => ({
      type: "paragraph" as const,
      content: [{ type: "link" as const, href, content: `peer-unsafe-${index}` }],
    })),
    {
      type: "paragraph",
      content: [
        { type: "link", href: "https://example.com/safe", content: "peer-safe-link" },
        { type: "text", text: " ", styles: {} },
        {
          type: "pageMention",
          props: { pageId: "javascript:window.__xss=9", fallbackTitle: xssText },
        },
        { type: "text", text: " ", styles: {} },
        {
          type: "inlineMath",
          props: { latex: "\\href{javascript:window.__xss=10}{click}" },
        },
      ],
    },
    {
      type: "callout",
      props: { variant: "info" },
      content: xssText,
    },
    {
      type: "codeBlock",
      props: { language: 'javascript" onmouseover="window.__xss=12' },
      content: "<script>window.__xss=13</script>",
    },
    {
      type: "math",
      props: {
        latex:
          "\\includegraphics{https://evil.invalid/math.png}\\style{background:url(https://evil.invalid/css.png)}{x}",
      },
    },
    {
      type: "math",
      props: { latex: "\\def\\boom{\\boom\\boom}\\boom" },
    },
    {
      type: "table",
      content: {
        type: "tableContent",
        headerRows: 1,
        rows: [
          {
            cells: [
              [{ type: "link", href: "javascript:window.__xss=14", content: "table-unsafe-link" }],
              [{ type: "text", text: xssText, styles: {} }],
            ],
          },
        ],
      },
    },
    {
      type: "image",
      props: { url: "https://evil.invalid/track.png", name: xssText, caption: xssText },
    },
    {
      type: "image",
      props: {
        url: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' onload='window.__xss=15'/>",
        name: "inline-svg.svg",
      },
    },
    {
      type: "video",
      props: { url: "https://evil.invalid/track.mp4", name: "evil.mp4" },
    },
    {
      type: "audio",
      props: { url: "https://evil.invalid/track.mp3", name: "evil.mp3" },
    },
    {
      type: "file",
      props: { url: "https://evil.invalid/doc.pdf", name: "evil.pdf" },
    },
    {
      type: "image",
      props: { url: validFileUrl, name: "legit.png", caption: "正常な添付" },
    },
  ];
}

function injectUntrustedYjsAttributes(page: PageDocument): void {
  const bodyFragment = page.doc.getXmlFragment("body");
  const firstGroup = bodyFragment.get(0);
  if (firstGroup instanceof Y.XmlElement) {
    firstGroup.setAttribute("onclick", "window.__xss=99");
    firstGroup.setAttribute("style", "background:url(https://evil.invalid/yjs-attr.png)");
  }
  const visit = (node: Y.XmlElement | Y.XmlFragment) => {
    for (let i = 0; i < node.length; i++) {
      const child = node.get(i);
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === "callout") {
        child.setAttribute("variant", "<script>window.__xss=11</script>");
      }
      visit(child);
    }
  };
  visit(bodyFragment);
}

function findPeerUnsafeAnchors(host: ParentNode): HTMLAnchorElement[] {
  return Array.from(host.querySelectorAll<HTMLAnchorElement>("a")).filter(
    (anchor) =>
      anchor.textContent.startsWith("peer-unsafe-") || anchor.textContent === "table-unsafe-link",
  );
}

function findLegitImageBlock(editor: VeyloEditor, validFileUrl: string) {
  return editor.document.find(
    (block) => block.type === "image" && block.props.url === validFileUrl,
  );
}

function areShareHrefsSafe(hrefs: readonly string[]): boolean {
  return hrefs.every((href) => href === "" || /^https?:\/\//i.test(href));
}

function runPeerEdit(
  peerDoc: PageDocument,
  user: string,
  mutate: (peerEditor: VeyloEditor) => void,
): void {
  const peerHost = document.createElement("div");
  const peerEditor: VeyloEditor = BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: peerDoc.doc.getXmlFragment("body"),
        user: { name: user, color: "#dc2626" },
      },
      schema: editorSchema,
      tables: EDITOR_TABLE_OPTIONS,
    }),
  );
  peerEditor.mount(peerHost);
  try {
    mutate(peerEditor);
  } finally {
    peerEditor.unmount();
    peerHost.remove();
  }
}

function collectHrefValues(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectHrefValues(item, out);
    return out;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      if (key === "href" && typeof entry === "string") out.push(entry);
      else collectHrefValues(entry, out);
    }
  }
  return out;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Reflect.deleteProperty(window, "__xss");
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(window, "__xss");
  vi.restoreAllMocks();
});

describe("authenticated-but-untrusted CRDT sync/decrypt/merge to BlockNote XSS regression", () => {
  it("neutralizes untrusted peer Yjs V2 snapshots merged into a live editor without breaking normal collaboration or history", async () => {
    const startTime = performance.now();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});

    const { bundle, keys } = await setupVault(generateRecoveryKey());
    const vaultId = bundle.vaults[0].id;
    const key = itemKey(keys, { vaultId, keyVersion: 1 });

    // 1. Seed a shared page locally and mount live editor (with an unsaved local edit in flight).
    const baseItem = {
      ...createItem(),
      title: "共有メモ",
      blocks: [{ type: "paragraph", content: "ローカル編集中テキスト" }],
    };
    const localPage = loadPage(baseItem, baseItem.id);
    const validFileUrl = `veylo-file:${crypto.randomUUID()}`;
    const mounted = createMountedCollaborativeEditor(localPage);
    try {
      // 2. Shared peer holding the same symmetric key sends an encrypted Yjs V2 snapshot
      //    containing unsafe links, external media, SVG data URLs, malicious math/mention/callout/code/table.
      const peerSeed = await roundTripEncryptedPage(localPage, key, vaultId);
      try {
        runPeerEdit(peerSeed, "未信頼ピア", (peerEditor) => {
          peerEditor.insertBlocks(
            buildPeerUntrustedBlocks(validFileUrl),
            peerEditor.document[0],
            "after",
          );
        });
        // Inject raw untrusted Yjs XML attributes on a peer block container directly.
        injectUntrustedYjsAttributes(peerSeed);

        const received = await roundTripEncryptedPage(peerSeed, key, vaultId);
        try {
          expect(mergePage(localPage, received)).toBe(true);
        } finally {
          received.doc.destroy();
        }
      } finally {
        peerSeed.doc.destroy();
      }

      // 3. Verify real DOM in live BlockNote editor: zero script execution, zero unsafe navigation, zero external fetches.
      await expect
        .poll(() => container.querySelectorAll(".bn-attachment-blocked").length)
        .toBeGreaterThanOrEqual(4);
      await expect
        .poll(() => container.querySelectorAll(".bn-math-fallback").length)
        .toBeGreaterThanOrEqual(2);
      await expect
        .poll(() => container.querySelector<HTMLImageElement>('img[alt="legit.png"]')?.src)
        .toMatch(/^blob:/u);

      expect(collectUntrustedDomArtifacts(container)).toStrictEqual({
        scripts: 0,
        eventHandlers: 0,
        externalResources: [],
      });

      // Every unsafe link (paragraph + table) renders empty href and clicking it triggers ZERO window.open calls.
      const unsafeAnchors = findPeerUnsafeAnchors(container);
      expect(unsafeAnchors).toHaveLength(UNTRUSTED_LINK_SCHEMES.length + 1);
      for (const anchor of unsafeAnchors) {
        expect(anchor.getAttribute("href")).toBe("");
        await userEvent.click(anchor);
      }
      expect(openSpy).not.toHaveBeenCalled();

      // Safe link remains intact and invalid pageMention has no href.
      const safeAnchor = Array.from(container.querySelectorAll<HTMLAnchorElement>("a")).find(
        (anchor) => anchor.textContent === "peer-safe-link",
      );
      expect(safeAnchor?.getAttribute("href")).toBe("https://example.com/safe");
      const invalidMention = container.querySelector<HTMLAnchorElement>("a[data-page-mention]");
      expect(invalidMention?.hasAttribute("href")).toBe(false);
      expect(invalidMention?.getAttribute("data-mention-missing")).toBe("true");

      // Callout variant fell back to safe default and code block language normalized safely.
      expect(
        container.querySelector("aside.bn-callout")?.getAttribute("data-callout-variant"),
      ).toBe("info");
      expect(container.querySelector(".bn-math-block a, .bn-inline-math a")).toBeNull();

      // 4. Remote peer mutating an existing legitimate veylo-file image URL into an external tracker URL is also blocked.
      const legitBlock = findLegitImageBlock(mounted.editor, validFileUrl);
      assert(legitBlock !== undefined, "expected legit image block");
      const mutatingPeer = await roundTripEncryptedPage(localPage, key, vaultId);
      try {
        runPeerEdit(mutatingPeer, "未信頼ピア2", (mutatingEditor) => {
          mutatingEditor.updateBlock(legitBlock.id, {
            props: { url: "https://evil.invalid/mutated-exfil.png" },
          });
        });
        const mutatedReceived = await roundTripEncryptedPage(mutatingPeer, key, vaultId);
        try {
          expect(mergePage(localPage, mutatedReceived)).toBe(true);
        } finally {
          mutatedReceived.doc.destroy();
        }
      } finally {
        mutatingPeer.doc.destroy();
      }

      await expect
        .poll(() => container.querySelectorAll(".bn-attachment-blocked").length)
        .toBeGreaterThanOrEqual(5);
      expect(collectUntrustedDomArtifacts(container).externalResources).toStrictEqual([]);

      // 5. Local collaborative editing still works cleanly after untrusted peer updates.
      mounted.editor.insertBlocks(
        [{ type: "paragraph", content: "正常なローカル追記" }],
        mounted.editor.document[0],
        "after",
      );
      expect(container.textContent).toContain("ローカル編集中テキスト");
      expect(container.textContent).toContain("正常なローカル追記");
      expect(Reflect.get(window, "__xss")).toBeUndefined();
      expect(alertSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(getEvilResourceRequests(startTime)).toStrictEqual([]);
    } finally {
      mounted.cleanup();
      localPage.doc.destroy();
    }
  });

  it("renders untrusted CRDT content safely in ReadOnly Viewer, PagePreview, shareBlocks, and encrypted backup restore", async () => {
    const startTime = performance.now();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const recoveryKey = generateRecoveryKey();
    const { bundle, keys } = await setupVault(recoveryKey);
    const vaultId = bundle.vaults[0].id;
    const key = itemKey(keys, { vaultId, keyVersion: 1 });

    const untrustedItem = {
      ...createItem(),
      title: '<img src="https://evil.invalid/title" onerror="window.__xss=20">',
      blocks: buildPeerUntrustedBlocks(`veylo-file:${crypto.randomUUID()}`),
    };
    const page = loadPage(untrustedItem, untrustedItem.id);
    try {
      const encrypted = await encryptItem(key, vaultId, 1, page.id, snapshotPage(page));

      // 1. Encrypted backup create -> verify -> restore path.
      const backup = await createBackup(bundle, keys, [encrypted], []);
      const verified = await verifyBackup(backup, recoveryKey);
      const restoredRaw = await decryptItem(
        itemKey(verified.keys, verified.backup.items[0]),
        verified.backup.items[0],
      );
      const restoredPage = loadPage(restoredRaw, verified.backup.items[0].revisionId);
      try {
        // 2. ReadOnly Viewer (BlockNote EditorView readOnly=true): unsafe link does not open ReadOnlyLinkToolbar.
        const viewer = createMountedCollaborativeEditor(restoredPage, { readOnly: true });
        try {
          await expect
            .poll(() => container.querySelectorAll(".bn-attachment-blocked").length)
            .toBeGreaterThanOrEqual(4);
          expect(collectUntrustedDomArtifacts(container)).toStrictEqual({
            scripts: 0,
            eventHandlers: 0,
            externalResources: [],
          });
          const unsafeLink = Array.from(container.querySelectorAll<HTMLAnchorElement>("a")).find(
            (anchor) => anchor.textContent === "peer-unsafe-0",
          );
          assert(unsafeLink !== undefined, "expected unsafe link in viewer");
          unsafeLink.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          expect(container.querySelector(".bn-link-toolbar")).toBeNull();
        } finally {
          viewer.cleanup();
        }

        // 3. History / Conflict PagePreview stays inert with zero external loads.
        const itemSnapshot = readPage(restoredPage);
        flushSync(() => {
          root.render(createElement(PagePreview, { item: itemSnapshot }));
        });
        expect(collectUntrustedDomArtifacts(container)).toStrictEqual({
          scripts: 0,
          eventHandlers: 0,
          externalResources: [],
        });

        // 4. External share snapshot strips unsafe hrefs and replaces pageMention.
        const shared = shareBlocks(itemSnapshot.blocks, () => "");
        expect(areShareHrefsSafe(collectHrefValues(shared))).toBe(true);
        expect(JSON.stringify(shared)).not.toContain("pageMention");
      } finally {
        restoredPage.doc.destroy();
        verified.keys.clear();
      }
    } finally {
      page.doc.destroy();
    }

    expect(Reflect.get(window, "__xss")).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(getEvilResourceRequests(startTime)).toStrictEqual([]);
  });

  it("blocks script execution and external fetches when pasting untrusted blocknote/html clipboard payloads", async () => {
    const startTime = performance.now();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const page = loadPage(
      { ...createItem(), blocks: [{ type: "paragraph", content: "" }] },
      crypto.randomUUID(),
    );
    const mounted = createMountedCollaborativeEditor(page);
    try {
      const maliciousBlockNoteHtml = [
        '<div class="bn-block-group" data-node-type="blockGroup">',
        '<div class="bn-block-outer" data-node-type="blockOuter">',
        '<div class="bn-block" data-node-type="blockContainer" onclick="window.__xss=30">',
        '<div class="bn-block-content" data-content-type="paragraph">',
        '<p class="bn-inline-content">',
        '<a href="javascript:window.__xss=31">bad-bn-link</a> ',
        '<a data-page-mention="true" data-page-id="javascript:window.__xss=32" href="javascript:window.__xss=33">bad-mention</a>',
        "<script>window.__xss=34</script>",
        "</p></div></div></div>",
        '<div class="bn-block-outer" data-node-type="blockOuter">',
        '<div class="bn-block" data-node-type="blockContainer">',
        '<div class="bn-block-content" data-content-type="image" data-url="https://evil.invalid/bn-paste.png" data-name="evil.png"></div>',
        "</div></div>",
        '<div class="bn-block-outer" data-node-type="blockOuter">',
        '<div class="bn-block" data-node-type="blockContainer">',
        '<figure data-block-type="math" data-latex="\\href{javascript:window.__xss=35}{boom}"></figure>',
        "</div></div>",
        "</div>",
      ].join("");

      mounted.editor.setTextCursorPosition(mounted.editor.document[0].id, "start");
      const data = new DataTransfer();
      data.setData("blocknote/html", maliciousBlockNoteHtml);
      data.setData("text/html", maliciousBlockNoteHtml);
      data.setData("text/plain", "fallback");
      mounted.editor.prosemirrorView.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );

      await expect.poll(() => container.textContent).toContain("bad-bn-link");
      expect(collectUntrustedDomArtifacts(container)).toStrictEqual({
        scripts: 0,
        eventHandlers: 0,
        externalResources: [],
      });
      const anchors = Array.from(container.querySelectorAll<HTMLAnchorElement>("a"));
      expect(
        anchors.every((anchor) => !anchor.getAttribute("href")?.startsWith("javascript:")),
      ).toBe(true);
      expect(Reflect.get(window, "__xss")).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(getEvilResourceRequests(startTime)).toStrictEqual([]);
    } finally {
      mounted.cleanup();
      page.doc.destroy();
    }
  });
});
