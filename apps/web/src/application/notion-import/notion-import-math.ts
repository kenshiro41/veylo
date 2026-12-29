import {
  MATH_BLOCK_TYPE,
  createInlineMathContent,
  extractBlockMathLatex,
  normalizeMathLatex,
  splitInlineMathText,
} from "@/application/pages/math-model";
import { isRecord } from "@veylo/shared";

function extractPlainText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((node) => {
      if (!isRecord(node)) return "";
      if (typeof node.text === "string") return node.text;
      return Array.isArray(node.content) ? extractPlainText(node.content) : "";
    })
    .join("");
}

function hasInlineCodeStyle(node: Record<string, unknown>): boolean {
  return isRecord(node.styles) && node.styles.code === true;
}

function rewriteInlineMathNodes(content: unknown[]): unknown[] {
  let changed = false;
  const result: unknown[] = [];
  for (const node of content) {
    if (!isRecord(node) || node.type !== "text" || typeof node.text !== "string") {
      result.push(node);
      continue;
    }
    if (hasInlineCodeStyle(node) || !node.text.includes("$")) {
      result.push(node);
      continue;
    }
    const segments = splitInlineMathText(node.text);
    const hasMath = segments.some((seg) => seg.kind === "inlineMath");
    if (!hasMath) {
      result.push(node);
      continue;
    }
    changed = true;
    for (const seg of segments) {
      if (seg.kind === "inlineMath") {
        result.push(createInlineMathContent(seg.latex));
      } else {
        result.push({ ...node, text: seg.value });
      }
    }
  }
  return changed ? result : content;
}

function rewriteTableCellContent(cell: unknown): unknown {
  if (Array.isArray(cell)) return rewriteInlineMathNodes(cell);
  if (isRecord(cell) && Array.isArray(cell.content)) {
    return { ...cell, content: rewriteInlineMathNodes(cell.content) };
  }
  return cell;
}

function rewriteTableRow(row: unknown): unknown {
  if (!isRecord(row) || !Array.isArray(row.cells)) return row;
  return { ...row, cells: row.cells.map(rewriteTableCellContent) };
}

function rewriteTableMath(content: unknown): unknown {
  if (!isRecord(content) || !Array.isArray(content.rows)) return content;
  return {
    ...content,
    rows: content.rows.map(rewriteTableRow),
  };
}

function isDollarFenceParagraph(block: unknown): block is Record<string, unknown> {
  if (!isRecord(block) || block.type !== "paragraph") return false;
  if (Array.isArray(block.children) && block.children.length > 0) return false;
  return extractPlainText(block.content).trim() === "$$";
}

function findClosingFence(blocks: readonly unknown[], startIndex: number): number {
  for (let index = startIndex + 1; index < blocks.length; index++) {
    const candidate = blocks[index];
    if (isDollarFenceParagraph(candidate)) return index;
    if (!isRecord(candidate) || candidate.type !== "paragraph") return -1;
    if (Array.isArray(candidate.children) && candidate.children.length > 0) return -1;
  }
  return -1;
}

function withOptionalChildren(
  block: Record<string, unknown>,
  children: unknown[] | undefined,
): Record<string, unknown> {
  return children ? { ...block, children } : block;
}

function tryParagraphBlockMath(
  block: Record<string, unknown>,
  children: unknown[] | undefined,
): Record<string, unknown> | null {
  if (block.type !== "paragraph") return null;
  const blockLatex = extractBlockMathLatex(extractPlainText(block.content));
  if (blockLatex === null) return null;
  return withOptionalChildren(
    {
      ...(block.id ? { id: block.id } : {}),
      type: MATH_BLOCK_TYPE,
      props: { latex: blockLatex },
    },
    children,
  );
}

function normalizeSingleBlockMath(block: unknown): unknown {
  if (!isRecord(block)) return block;
  const children = Array.isArray(block.children)
    ? normalizeImportedMathBlocks(block.children)
    : undefined;
  const paragraphMath = tryParagraphBlockMath(block, children);
  if (paragraphMath) return paragraphMath;
  if (block.type === "codeBlock") return withOptionalChildren(block, children);
  if (block.type === "table") {
    return withOptionalChildren({ ...block, content: rewriteTableMath(block.content) }, children);
  }
  if (Array.isArray(block.content)) {
    return withOptionalChildren(
      { ...block, content: rewriteInlineMathNodes(block.content) },
      children,
    );
  }
  return withOptionalChildren(block, children);
}

function tryConsumeFencedMath(
  blocks: readonly unknown[],
  startIndex: number,
): { block: Record<string, unknown>; nextIndex: number } | null {
  const current = blocks[startIndex];
  if (!isDollarFenceParagraph(current)) return null;
  const closingIndex = findClosingFence(blocks, startIndex);
  if (closingIndex <= startIndex + 1) return null;
  const lines = blocks
    .slice(startIndex + 1, closingIndex)
    .map((entry) => (isRecord(entry) ? extractPlainText(entry.content) : ""));
  const latex = normalizeMathLatex(lines.join("\n").trim());
  if (!latex) return null;
  return {
    block: {
      ...(current.id ? { id: current.id } : {}),
      type: MATH_BLOCK_TYPE,
      props: { latex },
    },
    nextIndex: closingIndex,
  };
}

/** Convert Markdown `$$...$$` display math and `$...$` inline math into Veylo math blocks/atoms. */
export function normalizeImportedMathBlocks(blocks: readonly unknown[]): unknown[] {
  const output: unknown[] = [];
  for (let index = 0; index < blocks.length; index++) {
    const fenced = tryConsumeFencedMath(blocks, index);
    if (fenced) {
      output.push(fenced.block);
      index = fenced.nextIndex;
      continue;
    }
    output.push(normalizeSingleBlockMath(blocks[index]));
  }
  return output;
}
