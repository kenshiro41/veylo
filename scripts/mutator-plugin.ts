import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineMutator, type AstNode, type MutationSpec } from "@mizchi/mutator";
import { groups } from "./mutation-targets.ts";

type Edit = { start: number; end: number; replacement: string };

function editFor(source: string, from: string, to: string): Edit {
  const offset = source.indexOf(from);
  if (offset < 0 || offset !== source.lastIndexOf(from))
    throw new Error(`Missing or ambiguous mutation target: ${from}`);
  // Keep the unchanged context out of the switch, while retaining the exact original edit.
  let start = 0;
  let end = from.length;
  let replacementEnd = to.length;
  while (start < end && start < replacementEnd && from[start] === to[start]) start++;
  while (
    end > start &&
    replacementEnd > start &&
    from[end - 1] === to[replacementEnd - 1]
  ) {
    end--;
    replacementEnd--;
  }
  // Include one original character for pure insertions, to anchor the AST range.
  if (start === end) {
    if (start > 0) start--;
    else if (end < from.length) {
      end++;
      replacementEnd++;
    }
  }
  return { start: offset + start, end: offset + end, replacement: to.slice(start, replacementEnd) };
}

function contains(node: AstNode, edit: Edit) {
  return node.start <= edit.start && node.end >= edit.end;
}

function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string" &&
    "start" in value &&
    typeof value.start === "number" &&
    "end" in value &&
    typeof value.end === "number"
  );
}

function childContains(node: AstNode, edit: Edit) {
  const values: unknown[] = Object.values(node);
  return values.some((value) =>
    Array.isArray(value)
      ? value.some((child: unknown) => isNode(child) && contains(child, edit))
      : isNode(value) && contains(value, edit),
  );
}

function loadEdits() {
  const sources = new Map<string, string>();
  const edits = new Map<string, Edit[]>();
  for (const [file, , changes] of groups) {
    const source = sources.get(file) ?? readFileSync(resolve(file), "utf8");
    sources.set(file, source);
    const targets = edits.get(source) ?? [];
    for (const [from, to] of changes) targets.push(editFor(source, from, to));
    edits.set(source, targets);
  }
  return edits;
}

const edits = loadEdits();

export default defineMutator({
  name: "VeyloSemantic",
  cacheKey: JSON.stringify(groups),
  visit(node, context) {
    const targets = edits.get(context.source);
    if (!targets) return;
    return targets
      .filter((edit) => contains(node, edit) && !childContains(node, edit))
      .map(({ start, end, replacement }): MutationSpec => ({ range: { start, end }, replacement }));
  },
});
