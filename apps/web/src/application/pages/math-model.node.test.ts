import { describe, expect, it } from "vite-plus/test";
import {
  MAX_MATH_LATEX_LENGTH,
  createInlineMathContent,
  extractBlockMathLatex,
  findForbiddenMathCommand,
  normalizeMathLatex,
  splitInlineMathText,
  validateMathLatex,
} from "@/application/pages/math-model";

describe("math-model", () => {
  it("normalizes control characters and enforces length bounds", () => {
    expect(normalizeMathLatex(null)).toBe("");
    expect(normalizeMathLatex("a\r\nb\u0000\u0007\tc")).toBe("a\nb\tc");
    expect(normalizeMathLatex("x".repeat(MAX_MATH_LATEX_LENGTH + 20))).toHaveLength(
      MAX_MATH_LATEX_LENGTH,
    );
  });

  it.for([
    { label: "href", expr: "\\href{https://evil.example}{click}", expected: "\\href" },
    { label: "url", expr: "\\url{javascript:alert(1)}", expected: "\\url" },
    {
      label: "includegraphics",
      expr: "\\includegraphics{https://evil.example/a.png}",
      expected: "\\includegraphics",
    },
    { label: "htmlStyle", expr: "\\htmlStyle{color:red}{x}", expected: "\\htmlStyle" },
    { label: "htmlClass", expr: "\\htmlClass{x}{y}", expected: "\\htmlClass" },
    { label: "htmlData", expr: "\\htmlData{x=1}{y}", expected: "\\htmlData" },
    { label: "htmlId", expr: "\\htmlId{a}{b}", expected: "\\htmlId" },
    { label: "gdef", expr: "\\gdef\\a{\\a}\\a", expected: "\\gdef" },
    { label: "def", expr: "\\def\\x{1}", expected: "\\def" },
    { label: "newcommand", expr: "\\newcommand{\\x}{1}", expected: "\\newcommand" },
    { label: "input", expr: "\\input{/etc/passwd}", expected: "\\input" },
    { label: "case-insensitive", expr: "\\HREF{x}{y}", expected: "\\HREF" },
    { label: "after matrix break", expr: "a \\\\\\href{x}{y}", expected: "\\href" },
  ])("rejects forbidden command ($label)", ({ expr, expected }) => {
    expect(findForbiddenMathCommand(expr)).toBe(expected);
    const result = validateMathLatex(expr);
    expect(result.ok).toBe(false);
  });

  it("allows safe LaTeX including matrix line breaks and valid commands", () => {
    const matrix = "\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}";
    expect(findForbiddenMathCommand(matrix)).toBeNull();
    expect(validateMathLatex(matrix)).toStrictEqual({ ok: true, latex: matrix, empty: false });
    expect(validateMathLatex("   ")).toStrictEqual({ ok: true, latex: "", empty: true });
    const oversized = validateMathLatex("a".repeat(MAX_MATH_LATEX_LENGTH + 1));
    expect(oversized.ok).toBe(false);
    expect(oversized).toStrictEqual({
      ok: false,
      latex: "a".repeat(MAX_MATH_LATEX_LENGTH),
      reason: `数式が長すぎます（${MAX_MATH_LATEX_LENGTH}文字以内）`,
    });
  });

  it("extracts unambiguous display math blocks", () => {
    expect(extractBlockMathLatex("$$E = mc^2$$")).toBe("E = mc^2");
    expect(extractBlockMathLatex("$$\n\\int_0^1 x^2 dx\n$$")).toBe("\\int_0^1 x^2 dx");
    expect(extractBlockMathLatex("$$$$")).toBeNull();
    expect(extractBlockMathLatex("$$a$$ + $$b$$")).toBeNull();
    expect(extractBlockMathLatex("plain text")).toBeNull();
  });

  it("splits valid inline math while preserving currency and escaped dollars", () => {
    expect(splitInlineMathText("質量 $E = mc^2$ と運動量 $p = mv$ です")).toStrictEqual([
      { kind: "text", value: "質量 " },
      { kind: "inlineMath", latex: "E = mc^2" },
      { kind: "text", value: " と運動量 " },
      { kind: "inlineMath", latex: "p = mv" },
      { kind: "text", value: " です" },
    ]);
    expect(splitInlineMathText("価格は $10 と $20 です")).toStrictEqual([
      { kind: "text", value: "価格は $10 と $20 です" },
    ]);
    expect(splitInlineMathText("$10+$20")).toStrictEqual([{ kind: "text", value: "$10+$20" }]);
    expect(splitInlineMathText("escaped \\$x^2\\$ stays text")).toStrictEqual([
      { kind: "text", value: "escaped \\$x^2\\$ stays text" },
    ]);
    expect(splitInlineMathText("$$block$$ stays untouched")).toStrictEqual([
      { kind: "text", value: "$$block$$ stays untouched" },
    ]);
  });

  it("creates normalized inlineMath content payload", () => {
    expect(createInlineMathContent("a + b\u0000")).toStrictEqual({
      type: "inlineMath",
      props: { latex: "a + b" },
    });
  });
});
