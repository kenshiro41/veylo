import { describe, expect, it } from "vite-plus/test";
import {
  filterCodeLanguages,
  getCodeLanguageLabel,
  normalizeCodeLanguage,
} from "@/application/pages/code-languages";
import { tokenizeCode } from "@/ui/editor/code-highlight-engine";

function assertValidRanges(code: string, tokens: ReturnType<typeof tokenizeCode>) {
  let prevEnd = 0;
  for (const token of tokens) {
    expect(token.from).toBeGreaterThanOrEqual(prevEnd);
    expect(token.to).toBeGreaterThan(token.from);
    expect(token.to).toBeLessThanOrEqual(code.length);
    prevEnd = token.to;
  }
}

describe("code-languages", () => {
  it("normalizes aliases and falls back to plain text", () => {
    expect(normalizeCodeLanguage("ts")).toBe("typescript");
    expect(normalizeCodeLanguage("JS")).toBe("javascript");
    expect(normalizeCodeLanguage("shell")).toBe("bash");
    expect(normalizeCodeLanguage("py")).toBe("python");
    expect(normalizeCodeLanguage("unknown-lang")).toBe("text");
    expect(normalizeCodeLanguage(undefined)).toBe("text");
    expect(getCodeLanguageLabel("ts")).toBe("TypeScript");
    expect(getCodeLanguageLabel("text")).toBe("プレーンテキスト");
  });

  it("filters languages across English, Japanese, and katakana aliases", () => {
    expect(filterCodeLanguages("")).toBeDefined();
    expect(filterCodeLanguages("").length).toBeGreaterThanOrEqual(10);
    expect(filterCodeLanguages("ts").map((lang) => lang.id)).toContain("typescript");
    expect(filterCodeLanguages("TypeScript").map((lang) => lang.id)).toContain("typescript");
    expect(filterCodeLanguages("typescript").map((lang) => lang.id)).toContain("typescript");
    expect(filterCodeLanguages("たいぷすくりぷと").map((lang) => lang.id)).toContain("typescript");
    expect(filterCodeLanguages("ｔｓ").map((lang) => lang.id)).toContain("typescript");
    expect(filterCodeLanguages("しぇる").map((lang) => lang.id)).toContain("bash");
    expect(filterCodeLanguages("存在しない言語")).toEqual([]);
    expect(getCodeLanguageLabel(undefined)).toBe("プレーンテキスト");
    expect(getCodeLanguageLabel("no-such-lang")).toBe("プレーンテキスト");
  });
});

describe("tokenizeCode", () => {
  const samples: Array<{ language: string; code: string; expectedTypes: string[] }> = [
    {
      language: "typescript",
      code: '// note\nconst count: number = 42;\nconst label = "ok";',
      expectedTypes: ["comment", "keyword", "number", "string"],
    },
    {
      language: "javascript",
      code: "export function add(a, b) { return a + b; }",
      expectedTypes: ["keyword", "operator"],
    },
    {
      language: "json",
      code: '{"name": "veylo", "count": 3, "active": true}',
      expectedTypes: ["property", "string", "number", "keyword"],
    },
    {
      language: "html",
      code: '<!-- c --><div class="box">hello</div>',
      expectedTypes: ["comment", "tag", "property", "string"],
    },
    {
      language: "css",
      code: "@media (min-width: 600px) { .card { color: #fff; } }",
      expectedTypes: ["keyword", "number", "tag", "property"],
    },
    {
      language: "sql",
      code: "-- query\nSELECT id FROM pages WHERE active = true;",
      expectedTypes: ["comment", "keyword", "operator"],
    },
    {
      language: "bash",
      code: '# run\nexport NAME="veylo"\nif [ "$NAME" = "veylo" ]; then echo ok; fi',
      expectedTypes: ["comment", "keyword", "string"],
    },
    {
      language: "python",
      code: '# py\ndef greet(name):\n  return "hi" + name',
      expectedTypes: ["comment", "keyword", "string"],
    },
    {
      language: "rust",
      code: 'pub fn main() { let x = 10; let s = "rs"; }',
      expectedTypes: ["keyword", "number", "string"],
    },
    {
      language: "go",
      code: 'func main() { const msg = "go"; return }',
      expectedTypes: ["keyword", "string"],
    },
    {
      language: "yaml",
      code: '# cfg\nenabled: true\ncount: 12\ntitle: "veylo"',
      expectedTypes: ["comment", "property", "keyword", "number", "string"],
    },
    {
      language: "markdown",
      code: "# Title\n> quote\nUse `code` here",
      expectedTypes: ["keyword", "comment", "string"],
    },
  ];

  for (const sample of samples) {
    it(`tokenizes ${sample.language} with sorted non-overlapping ranges`, () => {
      const tokens = tokenizeCode(sample.code, sample.language);
      assertValidRanges(sample.code, tokens);
      const types = new Set<string>(tokens.map((t) => t.type));
      for (const expected of sample.expectedTypes) {
        expect(types.has(expected)).toBe(true);
      }
    });
  }

  it("returns empty tokens for plain text and unknown languages", () => {
    expect(tokenizeCode("const a = 1;", "text")).toEqual([]);
    expect(tokenizeCode("const a = 1;", "brainfuck")).toEqual([]);
    expect(tokenizeCode("", "typescript")).toEqual([]);
  });

  it("handles unterminated strings, block comments, edge HTML/CSS/YAML/Markdown constructs", () => {
    const cases: Array<{ language: string; code: string; expectedTypes: string[] }> = [
      {
        language: "typescript",
        code: '/* block */ const obj = { key: "esc\\"unterm',
        expectedTypes: ["comment", "keyword", "property", "string"],
      },
      {
        language: "typescript",
        code: "/* unterminated comment",
        expectedTypes: ["comment"],
      },
      {
        language: "html",
        code: "<!-- unclosed<div class='a' disabled><unclosed",
        expectedTypes: ["comment"],
      },
      {
        language: "html",
        code: "<div class='x'>text</div><broken",
        expectedTypes: ["tag", "property", "string"],
      },
      {
        language: "css",
        code: "/* c */ @media { content: 'ok'; 12px; ! }",
        expectedTypes: ["comment", "keyword", "property", "string", "number"],
      },
      {
        language: "yaml",
        code: "\n# c\nno-colon\nempty:\nneg: -5\nplain: hello\n",
        expectedTypes: ["comment", "property", "number"],
      },
      {
        language: "markdown",
        code: "plain `unclosed\n`closed` text\n",
        expectedTypes: ["string"],
      },
    ];
    for (const c of cases) {
      const tokens = tokenizeCode(c.code, c.language);
      assertValidRanges(c.code, tokens);
      const types = new Set<string>(tokens.map((t) => t.type));
      for (const expected of c.expectedTypes) {
        expect(types.has(expected)).toBe(true);
      }
    }
  });

  it("runs in linear time on a 50KB single-line input", () => {
    const huge = `const s = "${"a".repeat(50_000)}";`;
    const start = performance.now();
    const tokens = tokenizeCode(huge, "typescript");
    const elapsed = performance.now() - start;
    assertValidRanges(huge, tokens);
    expect(elapsed).toBeLessThan(250);
  });
});
