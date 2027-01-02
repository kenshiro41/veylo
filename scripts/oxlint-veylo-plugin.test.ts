import { describe, expect, test } from "bun:test";
import plugin, { isProjectImportSpecifier } from "./oxlint-veylo-plugin.mjs";

type ReportCall = {
  node: unknown;
  messageId: string;
};

function runRule(nodes: {
  imports?: string[];
  dynamicImports?: string[];
  exports?: string[];
}): ReportCall[] {
  const reports: ReportCall[] = [];
  const rule = plugin.rules["require-project-import-in-test"];
  const listeners = rule.create({
    report(call: ReportCall) {
      reports.push(call);
    },
  });

  for (const value of nodes.imports ?? []) {
    listeners.ImportDeclaration({ source: { type: "Literal", value } });
  }
  for (const value of nodes.dynamicImports ?? []) {
    listeners.ImportExpression({ source: { type: "Literal", value } });
  }
  for (const value of nodes.exports ?? []) {
    listeners.ExportNamedDeclaration({ source: { type: "Literal", value } });
  }
  listeners["Program:exit"]({ type: "Program" });
  return reports;
}

describe("oxlint-veylo-plugin", () => {
  test("recognizes relative, @/, and @veylo/ specifiers as project imports", () => {
    expect(isProjectImportSpecifier("./target")).toBe(true);
    expect(isProjectImportSpecifier("../shared/helper")).toBe(true);
    expect(isProjectImportSpecifier("@/application/vault")).toBe(true);
    expect(isProjectImportSpecifier("@veylo/core")).toBe(true);

    expect(isProjectImportSpecifier("vitest")).toBe(false);
    expect(isProjectImportSpecifier("valibot")).toBe(false);
    expect(isProjectImportSpecifier("node:path")).toBe(false);
    expect(isProjectImportSpecifier("@ariakit/react")).toBe(false);
  });

  test("reports when a test file imports only external packages or runtime modules", () => {
    const reports = runRule({ imports: ["vitest", "valibot", "node:path"] });
    expect(reports).toHaveLength(1);
    expect(reports[0]?.messageId).toBe("missingProjectImport");
  });

  test("reports when a test file has no imports at all", () => {
    const reports = runRule({});
    expect(reports).toHaveLength(1);
    expect(reports[0]?.messageId).toBe("missingProjectImport");
  });

  test("passes when a test file has a relative, alias, workspace, or dynamic project import", () => {
    expect(runRule({ imports: ["vitest", "./foo"] })).toEqual([]);
    expect(runRule({ imports: ["vitest", "../bar"] })).toEqual([]);
    expect(runRule({ imports: ["vitest", "@/ui/button"] })).toEqual([]);
    expect(runRule({ imports: ["vitest", "@veylo/crypto"] })).toEqual([]);
    expect(runRule({ imports: ["vitest"], dynamicImports: ["./lazy"] })).toEqual([]);
    expect(runRule({ exports: ["./re-exported"] })).toEqual([]);
  });
});
