import { type ReactNode } from "react";
import { useVault } from "@/application/vault.client";
import { type Item } from "@veylo/core";
import styles from "@/ui/panels.module.css";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function values(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function styledText(value: Record<string, unknown>): ReactNode {
  const marks = record(value.styles);
  let result: ReactNode = text(value.text);
  if (marks.bold) result = <strong>{result}</strong>;
  if (marks.italic) result = <em>{result}</em>;
  if (marks.underline) result = <u>{result}</u>;
  if (marks.strike) result = <s>{result}</s>;
  if (marks.code) result = <code>{result}</code>;
  return result;
}

function Inline({ content }: { content: unknown }) {
  if (typeof content === "string") return content;
  return values(content).map((value, index) => {
    const node = record(value);
    if (node.type === "link") {
      return (
        <span key={index}>
          <Inline content={node.content} /> ({text(node.href)})
        </span>
      );
    }
    return <span key={index}>{styledText(node)}</span>;
  });
}

function TablePreview({ content }: { content: unknown }) {
  const table = record(content);
  return (
    <div className={styles.tableScroll}>
      <table aria-label="表">
        <tbody>
          {values(table.rows).map((row, index) => (
            <tr key={index}>
              {values(record(row).cells).map((cell, column) => (
                <TableCell
                  key={column}
                  cell={cell}
                  header={typeof table.headerRows === "number" && index < table.headerRows}
                />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TableCell({ cell, header }: { cell: unknown; header: boolean }) {
  const props = record(record(cell).props);
  const content = Array.isArray(cell) ? cell : record(cell).content;
  const colSpan = typeof props.colspan === "number" && props.colspan > 0 ? props.colspan : 1;
  const rowSpan = typeof props.rowspan === "number" && props.rowspan > 0 ? props.rowspan : 1;
  const Tag = header ? "th" : "td";
  return (
    <Tag colSpan={colSpan} rowSpan={rowSpan}>
      <Inline content={content} />
    </Tag>
  );
}

function Attachment({ block }: { block: Record<string, unknown> }) {
  const props = record(block.props);
  return (
    <div className={styles.attachmentPreview}>
      <strong>{text(props.name) || "添付ファイル"}</strong>
      <div>{text(props.caption)}</div>
      <small>添付の内容はプレビューされません。</small>
    </div>
  );
}

function BlockBody({ block }: { block: Record<string, unknown> }) {
  const props = record(block.props);
  const body = <Inline content={block.content} />;
  switch (block.type) {
    case "heading":
      return <div className={styles.previewHeading}>{body}</div>;
    case "bulletListItem":
      return (
        <ul>
          <li>{body}</li>
        </ul>
      );
    case "numberedListItem":
      return (
        <ol start={typeof props.start === "number" ? props.start : undefined}>
          <li>{body}</li>
        </ol>
      );
    case "checkListItem":
      return (
        <div>
          <span aria-label={props.checked ? "完了" : "未完了"}>{props.checked ? "☑" : "☐"}</span>{" "}
          {body}
        </div>
      );
    case "codeBlock":
      return (
        <pre>
          <code>{body}</code>
        </pre>
      );
    case "table":
      return <TablePreview content={block.content} />;
    case "image":
    case "video":
    case "audio":
    case "file":
      return <Attachment block={block} />;
    default:
      return <div>{body}</div>;
  }
}

function Blocks({ blocks }: { blocks: unknown[] }) {
  return blocks.map((value, index) => {
    const block = record(value);
    return (
      <div key={index} className={styles.previewBlock}>
        <BlockBody block={block} />
        {values(block.children).length > 0 && (
          <div className={styles.nestedBlocks}>
            <Blocks blocks={values(block.children)} />
          </div>
        )}
      </div>
    );
  });
}

// Historical content is inert: no editor, media source, active link, or network request.
export function PagePreview({ item }: { item: Item }) {
  const parent = useVault((state) => state.items.find((page) => page.id === item.parentId)?.title);
  return (
    <div className={styles.pagePreview}>
      <h3>
        {item.icon} {item.title}
      </h3>
      <dl className={styles.previewMetadata}>
        <dt>タグ</dt>
        <dd>{item.tags.join("、") || "なし"}</dd>
        <dt>お気に入り</dt>
        <dd>{item.favorite ? "登録済み" : "未登録"}</dd>
        <dt>親ページ</dt>
        <dd>{item.parentId ? (parent ?? "現在は確認できません") : "なし"}</dd>
        <dt>並び順</dt>
        <dd>{item.order}</dd>
      </dl>
      <div className={styles.previewBody} role="region" aria-label="本文">
        {item.blocks.length ? <Blocks blocks={item.blocks} /> : <p>本文なし</p>}
      </div>
    </div>
  );
}
