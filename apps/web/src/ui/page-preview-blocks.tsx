import type { ReactNode } from "react";
import {
  CALLOUT_VARIANT_META,
  normalizeCalloutVariant,
  type TocHeadingEntry,
} from "@/application/pages/editor-block-models";
import { buildOccupancyGrid, normalizeTableContent } from "@/application/pages/table-utils";
import { Icon } from "@/ui/primitives/icon";
import { isRecord } from "@veylo/shared";
import styles from "@/ui/panels.module.css";

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function positions(value: unknown): [string, unknown][] {
  return Object.entries(Array.isArray(value) ? value : []);
}

export function TablePreview({
  content,
  renderInline,
}: {
  content: unknown;
  renderInline: (value: unknown) => ReactNode;
}) {
  const table = normalizeTableContent(content);
  const grid = buildOccupancyGrid(table);
  return (
    <div className={styles.tableScroll}>
      <table aria-label="表">
        <tbody>
          {positions(table.rows).map(([rowKey, row]) => {
            const rowIndex = Number(rowKey);
            const rowHeader = table.headerRows !== undefined && rowIndex < table.headerRows;
            return (
              <tr key={rowKey}>
                {positions(record(row).cells).map(([colKey, cell]) => {
                  const colIndex = Number(colKey);
                  const slot = grid
                    .at(rowIndex)
                    ?.find((entry) => entry?.row === rowIndex && entry.col === colIndex);
                  const absCol = slot?.absCol ?? colIndex;
                  const colHeader = table.headerCols !== undefined && absCol < table.headerCols;
                  return (
                    <TableCell
                      key={colKey}
                      cell={cell}
                      scope={rowHeader ? "col" : colHeader ? "row" : undefined}
                      renderInline={renderInline}
                    />
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function TableCell({
  cell,
  scope,
  renderInline,
}: {
  cell: unknown;
  scope: "col" | "row" | undefined;
  renderInline: (value: unknown) => ReactNode;
}) {
  const props = record(record(cell).props);
  const content = Array.isArray(cell) ? cell : record(cell).content;
  const colSpan = typeof props.colspan === "number" && props.colspan > 0 ? props.colspan : 1;
  const rowSpan = typeof props.rowspan === "number" && props.rowspan > 0 ? props.rowspan : 1;
  const bg = text(props.backgroundColor);
  const fg = text(props.textColor);
  const align = text(props.textAlignment);
  const Tag = scope ? "th" : "td";
  return (
    <Tag
      scope={scope}
      colSpan={colSpan}
      rowSpan={rowSpan}
      data-background-color={bg && bg !== "default" ? bg : undefined}
      data-text-color={fg && fg !== "default" ? fg : undefined}
      data-text-alignment={align && align !== "left" ? align : undefined}
    >
      {renderInline(content)}
    </Tag>
  );
}

export function CalloutPreview({
  block,
  body,
}: {
  block: Record<string, unknown>;
  body: ReactNode;
}) {
  const variant = normalizeCalloutVariant(record(block.props).variant);
  const meta = CALLOUT_VARIANT_META[variant];
  return (
    <aside
      className="bn-callout"
      data-callout-variant={variant}
      role="note"
      aria-label={`${meta.label}コールアウト`}
    >
      <div className="bn-callout-meta">
        <span className="bn-callout-badge-static">
          <Icon name={meta.iconName} size={14} />
          <span className="bn-callout-badge">{meta.label}</span>
        </span>
      </div>
      <div className="bn-callout-body">{body}</div>
    </aside>
  );
}

export function TocPreview({ headings }: { headings: readonly TocHeadingEntry[] }) {
  return (
    <nav className="bn-toc" data-block-type="tableOfContents" aria-label="目次">
      <div className="bn-toc-header">
        <Icon name="toc" size={14} />
        <span>目次</span>
      </div>
      {headings.length > 0 ? (
        <ol className="bn-toc-list">
          {headings.map((entry) => (
            <li
              key={entry.id}
              className="bn-toc-item"
              data-toc-depth={Math.min(entry.depth, 5)}
              data-toc-level={entry.level}
            >
              <span>{entry.text}</span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="bn-toc-empty">見出しがありません</p>
      )}
    </nav>
  );
}
