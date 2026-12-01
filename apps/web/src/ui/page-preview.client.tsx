import { type ReactNode, useEffect, useState } from "react";
import { attachmentUrl, useVault } from "@/application/vault.client";
import { Button } from "@/ui/primitives/button.client";
import { type Item } from "@veylo/core";
import styles from "@/ui/panels.module.css";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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
  return positions(content).map(([key, value]) => {
    const node = record(value);
    if (node.type === "link") {
      return (
        <span key={key}>
          <Inline content={node.content} /> ({text(node.href)})
        </span>
      );
    }
    return <span key={key}>{styledText(node)}</span>;
  });
}

function TablePreview({ content }: { content: unknown }) {
  const table = record(content);
  return (
    <div className={styles.tableScroll}>
      <table aria-label="表">
        <tbody>
          {positions(table.rows).map(([key, row]) => (
            <tr key={key}>
              {positions(record(row).cells).map(([column, cell]) => (
                <TableCell
                  key={column}
                  cell={cell}
                  header={typeof table.headerRows === "number" && Number(key) < table.headerRows}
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
          URL.revokeObjectURL(url);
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
      if (resource) URL.revokeObjectURL(resource);
    };
  }, [requested, value]);
  const load = () => {
    setState({ status: "loading" });
    setRequested(true);
  };
  return { state, load };
}

function AttachmentContent({
  value,
  name,
  image,
}: {
  value: string;
  name: string;
  image: boolean;
}) {
  const { state, load } = useAttachmentPreview(value);
  if (state.status === "ready") {
    return (
      <>
        {image && <img src={state.url} alt={name} />}
        <a href={state.url} download={name}>
          添付をダウンロード
        </a>
      </>
    );
  }
  if (state.status === "error") return <small role="status">添付を取得できませんでした。</small>;
  return <Button label="添付を確認" size="sm" busy={state.status === "loading"} onClick={load} />;
}

function Attachment({ block }: { block: Record<string, unknown> }) {
  const props = record(block.props);
  const name = text(props.name) || "添付ファイル";
  const value = text(props.url);
  return (
    <div className={styles.attachmentPreview}>
      <strong>{name}</strong>
      <div>{text(props.caption)}</div>
      {/^veylo-file:[0-9a-f-]{36}$/.test(value) ? (
        <AttachmentContent key={value} value={value} name={name} image={block.type === "image"} />
      ) : (
        <small>添付の内容は表示できません。</small>
      )}
    </div>
  );
}

const attachmentTypes = new Set(["image", "video", "audio", "file"]);

function HeadingBlock({ block }: { block: Record<string, unknown> }) {
  const props = record(block.props);
  const level = typeof props.level === "number" ? Math.max(4, Math.min(6, props.level + 3)) : 4;
  return (
    <div role="heading" aria-level={level} className={styles.previewHeading}>
      <Inline content={block.content} />
    </div>
  );
}

function BlockBody({ block }: { block: Record<string, unknown> }) {
  if (attachmentTypes.has(text(block.type))) return <Attachment block={block} />;
  const props = record(block.props);
  const body = <Inline content={block.content} />;
  switch (block.type) {
    case "heading":
      return <HeadingBlock block={block} />;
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
          {props.checked === true ? "完了：☑" : "未完了：☐"} {body}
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
    case "quote":
      return <blockquote>{body}</blockquote>;
    default:
      return <div>{body}</div>;
  }
}

function Blocks({ blocks }: { blocks: unknown[] }) {
  return positions(blocks).map(([key, value]) => {
    const block = record(value);
    return (
      <div key={text(block.id) || key} className={styles.previewBlock}>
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

// Preview text is inert. Encrypted attachments are fetched only by an explicit action.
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
