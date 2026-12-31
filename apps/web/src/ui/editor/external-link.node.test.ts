import { describe, expect, it } from "vite-plus/test";
import { classifyLinkUrl } from "@/ui/editor/external-link";

const BASE =
  "https://veylo.example/11111111-1111-4111-8111-111111111111/pages/22222222-2222-4222-8222-222222222222";

describe("classifyLinkUrl", () => {
  it("classifies external http and https links including protocol-relative URLs", () => {
    expect(classifyLinkUrl("https://example.org/docs?q=1#top", BASE)).toStrictEqual({
      kind: "external",
      href: "https://example.org/docs?q=1#top",
    });
    expect(classifyLinkUrl("http://example.org/path", BASE)).toStrictEqual({
      kind: "external",
      href: "http://example.org/path",
    });
    expect(classifyLinkUrl("//cdn.example.org/item", BASE)).toStrictEqual({
      kind: "external",
      href: "https://cdn.example.org/item",
    });
  });

  it("distinguishes internal in-app links from other same-origin URLs", () => {
    const wsId = crypto.randomUUID();
    const pageId = crypto.randomUUID();

    const route = classifyLinkUrl(`/${wsId}/pages/${pageId}`, BASE);
    expect(route).toMatchObject({
      kind: "internal",
      inApp: true,
      href: `https://veylo.example/${wsId}/pages/${pageId}`,
    });

    const pageHash = classifyLinkUrl(`#page=${pageId}`, BASE);
    expect(pageHash).toMatchObject({ kind: "internal", inApp: true });

    const fileHash = classifyLinkUrl(`#file=${pageId}`, BASE);
    expect(fileHash).toMatchObject({ kind: "internal", inApp: true });

    const otherSameOrigin = classifyLinkUrl("https://veylo.example/about", BASE);
    expect(otherSameOrigin).toMatchObject({ kind: "internal", inApp: false });
  });

  it("preserves allowed non-http schemes without expanding the allowlist", () => {
    expect(classifyLinkUrl("mailto:user@example.org", BASE)).toStrictEqual({
      kind: "other-safe",
      href: "mailto:user@example.org",
    });
    expect(classifyLinkUrl("tel:+819012345678", BASE)).toStrictEqual({
      kind: "other-safe",
      href: "tel:+819012345678",
    });
  });

  it("rejects dangerous, obfuscated, empty, and malformed URLs", () => {
    const unsafeInputs = [
      "",
      "   ",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "\u0001javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://veylo.example/123",
      "about:blank",
      "customapp://open?url=https://example.org",
      "http://[invalid",
    ];
    for (const input of unsafeInputs) {
      expect(classifyLinkUrl(input, BASE)).toStrictEqual({ kind: "unsafe" });
    }
  });
});
