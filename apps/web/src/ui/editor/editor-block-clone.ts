import type { Block, PartialBlock } from "@blocknote/core";
import type { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { isRecord } from "@veylo/shared";

export type VeyloBlock = Block<
  typeof editorSchema.blockSchema,
  typeof editorSchema.inlineContentSchema,
  typeof editorSchema.styleSchema
>;

export type VeyloPartialBlock = PartialBlock<
  typeof editorSchema.blockSchema,
  typeof editorSchema.inlineContentSchema,
  typeof editorSchema.styleSchema
>;

function cloneChildren(block: VeyloBlock): { children?: VeyloPartialBlock[] } {
  return block.children.length > 0 ? { children: block.children.map(stripBlockIds) } : {};
}

function cloneListOrQuoteBlock(block: VeyloBlock): VeyloPartialBlock | null {
  const children = cloneChildren(block);
  if (block.type === "bulletListItem") {
    return {
      type: "bulletListItem",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "numberedListItem") {
    return {
      type: "numberedListItem",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "checkListItem") {
    return {
      type: "checkListItem",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "toggleListItem") {
    return {
      type: "toggleListItem",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "quote") {
    return {
      type: "quote",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "callout") {
    return {
      type: "callout",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  return null;
}

/** Recursively clone a block without IDs so BlockNote assigns fresh IDs on insert. */
export function stripBlockIds(block: VeyloBlock): VeyloPartialBlock {
  const listOrQuote = cloneListOrQuoteBlock(block);
  if (listOrQuote) return listOrQuote;
  const children = cloneChildren(block);
  if (block.type === "paragraph") {
    return {
      type: "paragraph",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "heading") {
    return {
      type: "heading",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "codeBlock") {
    return {
      type: "codeBlock",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "table") {
    return {
      type: "table",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "math") {
    return {
      type: "math",
      props: structuredClone(block.props),
      ...children,
    };
  }
  return {
    type: block.type,
    props: structuredClone(block.props),
    ...children,
  };
}

export function isVeyloBlock(value: unknown): value is VeyloBlock {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.type === "string" &&
    isRecord(value.props) &&
    Array.isArray(value.children)
  );
}
