type LiteralSource = {
  type: "Literal";
  value: unknown;
};

type SourceNode = {
  source?: LiteralSource | null;
};

type ReportCall = {
  node: unknown;
  messageId: string;
};

type RuleContext = {
  report: (call: ReportCall) => void;
};

type RuleListeners = {
  ImportDeclaration: (node: SourceNode) => void;
  ExportNamedDeclaration: (node: SourceNode) => void;
  ExportAllDeclaration: (node: SourceNode) => void;
  ImportExpression: (node: SourceNode) => void;
  "Program:exit": (node: { type: "Program" }) => void;
};

type VeyloOxlintPlugin = {
  meta: {
    name: string;
  };
  rules: {
    "require-project-import-in-test": {
      meta: {
        type: string;
        docs: { description: string };
        schema: unknown[];
        messages: Record<string, string>;
      };
      create: (context: RuleContext) => RuleListeners;
    };
  };
};

export declare function isProjectImportSpecifier(specifier: unknown): boolean;
declare const plugin: VeyloOxlintPlugin;
export default plugin;
