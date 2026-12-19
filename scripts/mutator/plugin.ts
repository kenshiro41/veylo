import {
  type AstNode,
  type MutationSpec,
  type MutatorVisitContext,
  defineMutator,
  definePlugin,
} from "@mizchi/mutator";

function isIdentifier(node: unknown, name?: string): node is AstNode {
  if (!node || typeof node !== "object") return false;
  const ast = node as AstNode;
  return ast.type === "Identifier" && (name === undefined || ast.name === name);
}

function isMemberProperty(node: unknown, propertyName: string): node is AstNode {
  if (!node || typeof node !== "object") return false;
  const ast = node as AstNode;
  return (
    ast.type === "MemberExpression" && !ast.computed && isIdentifier(ast.property, propertyName)
  );
}

function isNumericLiteral(node: unknown): node is AstNode & { value: number } {
  if (!node || typeof node !== "object") return false;
  const ast = node as AstNode;
  return ast.type === "Literal" && typeof ast.value === "number";
}

function isMultiplicationOfLiterals(node: unknown): node is AstNode {
  if (!node || typeof node !== "object") return false;
  const ast = node as AstNode;
  return (
    ast.type === "BinaryExpression" &&
    ast.operator === "*" &&
    isNumericLiteral(ast.left) &&
    isNumericLiteral(ast.right)
  );
}

function memberChain(node: AstNode, names: readonly string[]): AstNode | undefined {
  let current: unknown = node;
  for (let i = names.length - 1; i >= 0; i--) {
    if (!current || typeof current !== "object") return undefined;
    const call = current as AstNode;
    if (call.type !== "CallExpression" || !isMemberProperty(call.callee, names[i])) {
      return undefined;
    }
    current = call.callee.object;
  }
  return current && typeof current === "object" ? (current as AstNode) : undefined;
}

function isValibotCall(node: unknown, name: string): boolean {
  if (!node || typeof node !== "object") return false;
  const call = node as AstNode;
  return (
    call.type === "CallExpression" &&
    isMemberProperty(call.callee, name) &&
    isIdentifier(call.callee.object, "v")
  );
}

// Built-in EqualityOperator mutates `>` -> `>=` / `<=` only, not off-by-one integer/size limits (`> n` -> `> n + 1`, `v.maxLength(n)` -> `v.maxLength(n + 1)`).
const numericBoundary = defineMutator({
  name: "NumericBoundary",
  visit(node, ctx) {
    if (node.type === "BinaryExpression") {
      if (
        node.operator === ">" &&
        isNumericLiteral(node.right) &&
        Number.isInteger(node.right.value) &&
        node.right.value > 0
      ) {
        return [{ range: node.right, replacement: String(node.right.value + 1) }];
      }
      if (node.operator === ">" && isMultiplicationOfLiterals(node.right)) {
        return [{ range: node.right, replacement: `${ctx.text(node.right)} + 1` }];
      }
      if (
        node.operator === "+" &&
        isNumericLiteral(node.right) &&
        node.right.value === 1 &&
        isMemberProperty(node.left, "baseVersion")
      ) {
        return [{ range: node.right, replacement: "2" }];
      }
    }
    if (
      node.type === "CallExpression" &&
      isValibotCall(node, "maxLength") &&
      Array.isArray(node.arguments) &&
      isNumericLiteral(node.arguments[0]) &&
      Number.isInteger(node.arguments[0].value) &&
      node.arguments[0].value > 0
    ) {
      return [{ range: node.arguments[0], replacement: String(node.arguments[0].value + 1) }];
    }
  },
});

// Built-in mutators do not drop Valibot schema constraints (`v.literal`, `v.length`, `v.safeInteger`, `v.parse`).
const valibotContracts = defineMutator({
  name: "ValibotContracts",
  visit(node, ctx) {
    if (node.type !== "CallExpression") return;
    const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
    if (isValibotCall(node, "literal") && args.length === 1 && isNumericLiteral(args[0])) {
      const namespace = ctx.text((node.callee as AstNode).object as AstNode);
      return [{ replacement: `${namespace}.pipe(${namespace}.number(), ${namespace}.finite())` }];
    }
    if (isValibotCall(node, "pipe") && args.length > 1) {
      if (args.length === 2 && isIdentifier(args[0], "b64") && isValibotCall(args[1], "length")) {
        return [{ replacement: "b64" }];
      }
      const integer = args.findIndex((arg) => isValibotCall(arg, "safeInteger"));
      if (integer > 0) {
        const remaining = args.filter((_, index) => index !== integer).map((arg) => ctx.text(arg));
        return [{ replacement: `${ctx.text(node.callee as AstNode)}(${remaining.join(", ")})` }];
      }
    }
    if (
      isValibotCall(node, "parse") &&
      args.length === 2 &&
      isIdentifier(args[0]) &&
      String(args[0].name).endsWith("Schema")
    ) {
      return [{ replacement: ctx.text(args[1]) }];
    }
  },
});

// Built-in mutators do not drop Drizzle `and(..., eq(...))` clauses or skew `gt(..., Date.now())` expiration checks.
const drizzlePredicates = defineMutator({
  name: "DrizzlePredicates",
  visit(node, ctx) {
    if (node.type !== "CallExpression") return;
    const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
    if (isIdentifier(node.callee, "gt") && args.length === 2 && ctx.text(args[1]) === "Date.now()") {
      return [{ range: args[1], replacement: "Date.now() - 1" }];
    }
    if (isIdentifier(node.callee, "and") && args.length >= 2) {
      const specs: MutationSpec[] = [];
      for (const arg of args) {
        if ((arg.type === "CallExpression" && isIdentifier(arg.callee, "eq")) || isIdentifier(arg, "liveSession")) {
          specs.push({ range: arg, replacement: "undefined" });
        }
      }
      return specs;
    }
  },
});

// Built-in mutators skip tagged templates (`TaggedTemplateExpression`), so D1 CAS/scope SQL clauses require custom mutation.
const sqlTemplatePredicates = defineMutator({
  name: "SqlTemplatePredicates",
  visit(node) {
    if (node.type !== "TaggedTemplateExpression" || !isIdentifier(node.tag, "sql")) return;
    const quasi = node.quasi as AstNode | undefined;
    const quasis = Array.isArray(quasi?.quasis) ? (quasi.quasis as AstNode[]) : [];
    const specs: MutationSpec[] = [];
    const coalescePrefix = "coalesce(previous.version, 0) = ";
    const scopeClause = "previous.user_id = v.user_id and previous.vault_id = v.id";
    for (let i = 0; i < quasis.length; i++) {
      const current = quasis[i];
      const raw = String(current.value?.raw ?? "");
      if (raw.endsWith(coalescePrefix) && i + 1 < quasis.length) {
        const next = quasis[i + 1];
        specs.push({
          range: { start: current.end - 2 - coalescePrefix.length, end: next.start + 1 },
          replacement: "1 = 1",
        });
      }
      const scopeIndex = raw.indexOf(scopeClause);
      if (scopeIndex >= 0) {
        const start = current.start + 1 + scopeIndex;
        specs.push({
          range: { start, end: start + scopeClause.length },
          replacement: "1 = 1",
        });
      }
    }
    return specs;
  },
});

// Built-in CallExpression skips `await` inside `catch` blocks, and MissingAwait keeps `.catch(() => {})` error suppression intact.
const awaitAndPromiseControl = defineMutator({
  name: "AwaitAndPromiseControl",
  visit(node, ctx) {
    if (node.type === "CatchClause" && node.body?.type === "BlockStatement") {
      const body = Array.isArray(node.body.body) ? (node.body.body as AstNode[]) : [];
      const specs: MutationSpec[] = [];
      for (const statement of body) {
        if (
          statement.type === "ExpressionStatement" &&
          statement.expression?.type === "AwaitExpression" &&
          statement.expression.argument?.type === "CallExpression"
        ) {
          specs.push({ range: statement, replacement: ";" });
        }
      }
      return specs;
    }
    if (
      node.type === "CallExpression" &&
      isMemberProperty(node.callee, "catch") &&
      Array.isArray(node.arguments) &&
      node.arguments.length === 1
    ) {
      const handler = node.arguments[0] as AstNode;
      if (
        handler.type === "ArrowFunctionExpression" &&
        handler.body?.type === "BlockStatement" &&
        Array.isArray(handler.body.body) &&
        handler.body.body.length === 0
      ) {
        return [{ replacement: ctx.text(node.callee.object as AstNode) }];
      }
    }
  },
});

// Built-in LogicalOperator mutates `a ?? b` to `(a && b)`, which evaluates falsy `0` instead of always taking the fallback literal `b`.
const fallbackDrop = defineMutator({
  name: "FallbackDrop",
  visit(node, ctx) {
    if (node.type !== "LogicalExpression" || node.operator !== "??") return;
    const right = node.right as AstNode;
    if (
      right.type === "Literal" &&
      (typeof right.value === "number" ||
        typeof right.value === "boolean" ||
        typeof right.value === "string" ||
        right.value === null)
    ) {
      return [{ replacement: ctx.text(right) }];
    }
  },
});

// Built-in mutators do not replace scoped Dexie `where().equals().delete()` with `.clear()` or bypass `locks.request(..., run)` serialization.
const dexieAndLocksContracts = defineMutator({
  name: "DexieAndLocksContracts",
  visit(node, ctx) {
    if (node.type !== "CallExpression") return;
    const root = memberChain(node, ["where", "equals", "delete"]);
    if (root) return [{ replacement: `${ctx.text(root)}.clear()` }];
    if (
      isMemberProperty(node.callee, "request") &&
      isIdentifier(node.callee.object, "locks") &&
      Array.isArray(node.arguments) &&
      node.arguments.length === 2
    ) {
      return [{ replacement: `${ctx.text(node.arguments[1] as AstNode)}()` }];
    }
  },
});

function isInsideJsonStringifyArray(ctx: MutatorVisitContext): boolean {
  return (
    ctx.parent?.type === "ArrayExpression" &&
    ctx.key === "elements" &&
    ctx.source.slice(Math.max(0, ctx.parent.start - 20), ctx.parent.start).includes("JSON.stringify(")
  );
}

// Built-in ArrayElement/BooleanLiteral/RegexFlag do not substitute fixed AAD fields (preserving array arity), bypass `!pageDeleted` in `&&`, or drop regex `(?:a|b)` alternation branches.
const securityAndRegex = defineMutator({
  name: "SecurityAndRegex",
  visit(node, ctx) {
    if (isInsideJsonStringifyArray(ctx)) {
      if (isMemberProperty(node, "updatedAt")) return [{ replacement: "0" }];
      if (isMemberProperty(node, "deleted")) return [{ replacement: "false" }];
    }
    if (
      node.type === "UnaryExpression" &&
      node.operator === "!" &&
      ctx.parent?.type === "LogicalExpression" &&
      ctx.parent.operator === "&&" &&
      ctx.key === "right" &&
      ctx.text(node).includes("pageDeleted")
    ) {
      return [{ replacement: "true" }];
    }
    if (node.type === "Literal" && node.regex && typeof node.regex.pattern === "string") {
      const pattern = node.regex.pattern;
      const match = /\(\?:([^()|[\]\\]+)\|([^()|[\]\\]+)\)/.exec(pattern);
      if (!match) return;
      const mutatedPattern =
        pattern.slice(0, match.index) + match[1] + pattern.slice(match.index + match[0].length);
      return [{ replacement: `/${mutatedPattern}/${node.regex.flags ?? ""}` }];
    }
  },
});

export default definePlugin({
  name: "veylo-custom-mutators",
  mutators: [
    numericBoundary,
    valibotContracts,
    drizzlePredicates,
    sqlTemplatePredicates,
    awaitAndPromiseControl,
    fallbackDrop,
    dexieAndLocksContracts,
    securityAndRegex,
  ],
});
