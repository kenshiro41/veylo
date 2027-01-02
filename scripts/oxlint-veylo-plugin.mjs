const INTERNAL_SPECIFIER_PATTERN = /^(?:\.\.?\/|@\/|@veylo\/)/u;

export function isProjectImportSpecifier(specifier) {
  return typeof specifier === "string" && INTERNAL_SPECIFIER_PATTERN.test(specifier);
}

const requireProjectImportInTest = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require unit/integration test files to import at least one project module rather than only testing external libraries or runtime built-ins.",
    },
    schema: [],
    messages: {
      missingProjectImport:
        "Test file does not import any project module (relative path, '@/', or '@veylo/'). Avoid tests that only verify external libraries or runtime built-ins.",
    },
  },
  create(context) {
    let hasProjectImport = false;

    const recordSource = (source) => {
      if (source && source.type === "Literal" && isProjectImportSpecifier(source.value)) {
        hasProjectImport = true;
      }
    };

    return {
      ImportDeclaration(node) {
        recordSource(node.source);
      },
      ExportNamedDeclaration(node) {
        recordSource(node.source);
      },
      ExportAllDeclaration(node) {
        recordSource(node.source);
      },
      ImportExpression(node) {
        recordSource(node.source);
      },
      "Program:exit"(node) {
        if (!hasProjectImport) {
          context.report({
            node,
            messageId: "missingProjectImport",
          });
        }
      },
    };
  },
};

export default {
  meta: {
    name: "veylo",
  },
  rules: {
    "require-project-import-in-test": requireProjectImportInTest,
  },
};
