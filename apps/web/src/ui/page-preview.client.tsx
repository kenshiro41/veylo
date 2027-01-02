import { type ReactNode, useEffect, useState } from "react";
import { getCodeLanguageLabel } from "@/application/pages/code-languages";
import {
  extractDocumentHeadings,
  type TocHeadingEntry,
} from "@/application/pages/editor-block-models";
import { INLINE_MATH_TYPE, MATH_BLOCK_TYPE } from "@/application/pages/math-model";
import { PAGE_MENTION_TYPE } from "@/application/pages/page-links-model";
import { attachmentUrl, releaseAttachmentUrl, useVault } from "@/application/vault.client";
import {
  CalloutPreview,
  InlineMathPreview,
  MathBlockPreview,
  PageMentionPreview,
  SuggestionTextPreview,
  TablePreview,
  TocPreview,
} from "@/ui/page-preview-blocks";
import { displayPageTitle } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { createPagePathSelector, describeParentPath } from "@/ui/workspaces/page-breadcrumbs-path";
import { type Item } from "@veylo/core";
import { isRecord } from "@veylo/shared";
import calloutTocStyles from "@/ui/editor/editor-callout-toc.module.css";
import mathStyles from "@/ui/editor/editor-math.module.css";
import themeStyles from "@/ui/editor/editor-theme.module.css";
import styles from "@/ui/panels.module.css";

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function values(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// The position is part of the identity of an immutable snapshot, including repeated text and cells.
function positions(value: unknown): [string, unknown][] {
  return Object.entries(values(value));
}

function ColorText({ marks, children }: { marks: Record<string, unknown>; children: ReactNode }) {
  return (
    <span
      data-text-color={text(marks.textColor)}
      data-background-color={text(marks.backgroundColor)}
    >
      {children}
    </span>
  );
}

function styledText(value: Record<string, unknown>): ReactNode {
  const marks = record(value.styles);
  let result: ReactNode = text(value.text);
  if (marks.bold) result = <strong>{result}</strong>;
  if (marks.italic) result = <em>{result}</em>;
  if (marks.underline) result = <u>{result}</u>;
  if (marks.strike) result = <s>{result}</s>;
  if (marks.code) result = <code>{result}</code>;
  if (marks.suggestion !== undefined) {
    result = <SuggestionTextPreview rawMark={marks.suggestion}>{result}</SuggestionTextPreview>;
  }
  return <ColorText marks={marks}>{result}</ColorText>;
}

function Inline({ content }: { content: unknown }) {
  if (typeof content === "string") return content;
  return positions(content).map(([key, value]) => {
    const node = record(value);
    if (node.type === "link") {
      return (
        <span key={key}>
          <Inline content={node.content} /> ({text(node.href)})
        </span>
      );
    }
    if (node.type === PAGE_MENTION_TYPE) {
      return <PageMentionPreview key={key} props={record(node.props)} />;
    }
    if (node.type === INLINE_MATH_TYPE) {
      return <InlineMathPreview key={key} props={record(node.props)} />;
    }
    if (node.type !== "text") {
      return <span key={key}>未対応のインライン要素：{text(node.type) || "不明"}</span>;
    }
    return <span key={key}>{styledText(node)}</span>;
  });
}

function renderInlineContent(content: unknown): ReactNode {
  return <Inline content={content} />;
}

type AttachmentState = { status: "idle" | "loading" | "error" } | { status: "ready"; url: string };

function useAttachmentPreview(value: string) {
  const [requested, setRequested] = useState(false);
  const [state, setState] = useState<AttachmentState>({ status: "idle" });
  useEffect(() => {
    if (!requested) return;
    let active = true;
    let resource: string | undefined;
    attachmentUrl(value)
      .then((url) => {
        if (!active) {
          releaseAttachmentUrl(url);
          return;
        }
        resource = url;
        setState({ status: "ready", url });
        return;
      })
      .catch(() => {
        if (active) setState({ status: "error" });
      });
    return () => {
      active = false;
      if (resource) releaseAttachmentUrl(resource);
    };
  }, [requested, value]);
  const load = () => {
    setState({ status: "loading" });
    setRequested(true);
  };
  return { state, load };
}

function AttachmentContent(p: { value: string; name: string; alt: string; image: boolean }) {
  const { state, load } = useAttachmentPreview(p.value);
  if (state.status === "ready") {
    return (
      <>
        {p.image && <img src={state.url} alt={p.alt} />}
        <a href={state.url} download={p.name}>
          添付をダウンロード
        </a>
      </>
    );
  }
  if (state.status === "error") return <output>添付を取得できませんでした。</output>;
  return <Button label="添付を確認" size="sm" busy={state.status === "loading"} onClick={load} />;
}

function Attachment({ block }: { block: Record<string, unknown> }) {
  const props = record(block.props);
  const name = text(props.name) || "添付ファイル";
  const alt = text(props.alt).trim() || name;
  const value = text(props.url);
  return (
    <div className={styles.attachmentPreview}>
      <strong>{name}</strong>
      <div>{text(props.caption)}</div>
      {value && !value.startsWith("veylo-file:") && <small>{value}</small>}
      {/^veylo-file:[0-9a-f-]{36}$/.test(value) ? (
        <AttachmentContent
          key={value}
          value={value}
          name={name}
          alt={alt}
          image={block.type === "image"}
        />
      ) : (
        <small>添付の内容は表示できません。</small>
      )}
    </div>
  );
}

const attachmentTypes = new Set(["image", "video", "audio", "file"]);

function HeadingBlock({ block }: { block: Record<string, unknown> }) {
  const props = record(block.props);
  const Heading =
    props.level === 2 ? "h5" : typeof props.level === "number" && props.level >= 3 ? "h6" : "h4";
  return (
    <Heading className={styles.previewHeading}>
      {props.isToggleable === true && <span>▾ 折りたたみ見出し：</span>}
      <Inline content={block.content} />
    </Heading>
  );
}

function BlockBody({
  block,
  headings,
}: {
  block: Record<string, unknown>;
  headings: readonly TocHeadingEntry[];
}) {
  const type = text(block.type) || "paragraph";
  if (attachmentTypes.has(type)) return <Attachment block={block} />;
  return <TextBlock type={type} block={block} headings={headings} />;
}

function CheckListBlock({ block, body }: { block: Record<string, unknown>; body: ReactNode }) {
  return (
    <div>
      {record(block.props).checked === true ? "完了：☑" : "未完了：☐"} {body}
    </div>
  );
}

function TextBlock({
  type,
  block,
  headings,
}: {
  type: string;
  block: Record<string, unknown>;
  headings: readonly TocHeadingEntry[];
}) {
  const body = <Inline content={block.content} />;
  switch (type) {
    case "heading":
      return <HeadingBlock block={block} />;
    case "callout":
      return <CalloutPreview block={block} body={body} />;
    case "tableOfContents":
      return <TocPreview headings={headings} />;
    case MATH_BLOCK_TYPE:
      return <MathBlockPreview block={block} />;
    case "checkListItem":
      return <CheckListBlock block={block} body={body} />;
    case "toggleListItem":
      return (
        <div>
          <span>▾ 折りたたみリスト：</span>
          {body}
        </div>
      );
    case "codeBlock":
      return (
        <div>
          <small>{getCodeLanguageLabel(record(block.props).language)}</small>
          <pre>
            <code>{body}</code>
          </pre>
        </div>
      );
    case "table":
      return <TablePreview content={block.content} renderInline={renderInlineContent} />;
    case "quote":
      return <blockquote>{body}</blockquote>;
    case "divider":
      return <hr />;
    case "pageBreak":
      return <hr aria-label="区切り線" />;
    case "paragraph":
      return <div>{body}</div>;
    default:
      return (
        <div>
          <p>未対応のブロック：{type}</p>
          {body}
        </div>
      );
  }
}

type PreviewBlock = { key: string; block: Record<string, unknown> };
type BlockGroup = {
  kind: "numberedListItem" | "bulletListItem" | "block";
  entries: PreviewBlock[];
};

function listKind(block: Record<string, unknown>): BlockGroup["kind"] {
  if (block.type === "numberedListItem") return "numberedListItem";
  if (block.type === "bulletListItem") return "bulletListItem";
  return "block";
}

function groupBlocks(blocks: unknown[]): BlockGroup[] {
  const groups: BlockGroup[] = [];
  for (const [key, value] of positions(blocks)) {
    const block = record(value);
    const kind = listKind(block);
    const entry = { key: text(block.id) || key, block };
    const previous = groups.at(-1);
    if (kind !== "block" && previous?.kind === kind) previous.entries.push(entry);
    else groups.push({ kind, entries: [entry] });
  }
  return groups;
}

function BlockChildren({
  block,
  headings,
}: {
  block: Record<string, unknown>;
  headings: readonly TocHeadingEntry[];
}) {
  const children = values(block.children);
  if (!children.length) return null;
  return (
    <div className={styles.nestedBlocks}>
      <Blocks blocks={children} headings={headings} />
    </div>
  );
}

function BlockContent({
  block,
  headings,
}: {
  block: Record<string, unknown>;
  headings: readonly TocHeadingEntry[];
}) {
  const props = record(block.props);
  return (
    <div
      className={styles.previewBlock}
      data-background-color={text(props.backgroundColor)}
      data-text-color={text(props.textColor)}
      data-text-alignment={text(props.textAlignment)}
    >
      <BlockBody block={block} headings={headings} />
      <BlockChildren block={block} headings={headings} />
    </div>
  );
}

function ListEntry({
  block,
  numbered,
  headings,
}: {
  block: Record<string, unknown>;
  numbered: boolean;
  headings: readonly TocHeadingEntry[];
}) {
  const props = record(block.props);
  const start = numbered && typeof props.start === "number" ? props.start : undefined;
  return (
    <li
      value={start}
      data-background-color={text(props.backgroundColor)}
      data-text-color={text(props.textColor)}
      data-text-alignment={text(props.textAlignment)}
    >
      <Inline content={block.content} />
      <BlockChildren block={block} headings={headings} />
    </li>
  );
}

function ListGroup({
  group,
  headings,
}: {
  group: BlockGroup;
  headings: readonly TocHeadingEntry[];
}) {
  const numbered = group.kind === "numberedListItem";
  const Tag = numbered ? "ol" : "ul";
  return (
    <Tag className={styles.previewBlock}>
      {group.entries.map(({ key, block }) => (
        <ListEntry key={key} block={block} numbered={numbered} headings={headings} />
      ))}
    </Tag>
  );
}

function Blocks({ blocks, headings }: { blocks: unknown[]; headings: readonly TocHeadingEntry[] }) {
  return groupBlocks(blocks).map((group) => {
    if (group.kind === "block") {
      return group.entries.map(({ key, block }) => (
        <BlockContent key={key} block={block} headings={headings} />
      ));
    }
    return <ListGroup key={group.entries[0].key} group={group} headings={headings} />;
  });
}

// Preview text is inert. Encrypted attachments are fetched only by an explicit action.
export function PagePreview({ item }: { item: Item }) {
  const [selectPath] = useState(createPagePathSelector);
  const headings = extractDocumentHeadings(item.blocks);
  const parent = useVault((state) => {
    if (!item.parentId) return "なし";
    const path = selectPath({ items: state.items, selected: item.parentId });
    return describeParentPath(state.items, path, item.parentId);
  });
  return (
    <div className={styles.pagePreview}>
      <h3>
        {item.icon} {displayPageTitle(item.title)}
      </h3>
      <dl className={styles.previewMetadata}>
        <dt>タグ</dt>
        <dd>
          {item.tags.length ? (
            <ul className={styles.previewTags} aria-label="タグ">
              {Object.entries(item.tags).map(([key, tag]) => (
                <li key={key}>{tag}</li>
              ))}
            </ul>
          ) : (
            "なし"
          )}
        </dd>
        <dt>お気に入り</dt>
        <dd>{item.favorite ? "登録済み" : "未登録"}</dd>
        <dt>編集ロック</dt>
        <dd>{item.locked ? "ロック中" : "解除"}</dd>
        <dt>親ページ（現在の階層）</dt>
        <dd>{parent}</dd>
        <dt>並び順</dt>
        <dd>{item.order}</dd>
      </dl>
      <section
        className={`${styles.previewBody} ${themeStyles.preview} ${calloutTocStyles.preview} ${mathStyles.preview}`}
        aria-label="本文"
      >
        {item.blocks.length ? <Blocks blocks={item.blocks} headings={headings} /> : <p>本文なし</p>}
      </section>
    </div>
  );
}
