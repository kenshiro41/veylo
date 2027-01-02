import { type ReactNode, useEffect, useRef } from "react";
import {
  CALLOUT_VARIANT_META,
  normalizeCalloutVariant,
  type TocHeadingEntry,
} from "@/application/pages/editor-block-models";
import { normalizeMathLatex } from "@/application/pages/math-model";
import { scheduleMathRender } from "@/application/pages/math-render.client";
import { isMemberTarget, memberLabel } from "@/application/pages/member-mention.client";
import {
  MISSING_PAGE_MENTION_LABEL,
  resolvePageMentionDisplay,
} from "@/application/pages/page-links-model";
import { parseSuggestionMark } from "@/application/pages/page-suggestions";
import { buildOccupancyGrid, normalizeTableContent } from "@/application/pages/table-utils";
import { useVault } from "@/application/vault.client";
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

function useInertMathRender(latex: string, displayMode: boolean) {
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let active = true;
    scheduleMathRender(node, latex, {
      displayMode,
      isStale: () => !active,
    });
    return () => {
      active = false;
    };
  }, [displayMode, latex]);
  return ref;
}

function MemberPreview({ target }: { target: string }) {
  const label = useVault((state) => memberLabel(state, target));
  return <span className="bn-page-mention">{label}</span>;
}

export function PageMentionPreview({ props }: { props: Record<string, unknown> }) {
  if (isMemberTarget(props.pageId)) return <MemberPreview target={props.pageId} />;
  return <PageReference props={props} />;
}

function PageReference({ props }: { props: Record<string, unknown> }) {
  const resolved = useVault((state) =>
    resolvePageMentionDisplay(
      { pageId: props.pageId, fallbackTitle: props.fallbackTitle },
      state.phase === "open" ? state.items : [],
    ),
  );
  return (
    <span
      className="bn-page-mention"
      data-mention-missing={resolved.found ? "false" : "true"}
      title={resolved.found ? resolved.title : `${resolved.title}（${MISSING_PAGE_MENTION_LABEL}）`}
    >
      <span className="bn-page-mention-icon" aria-hidden="true">
        {resolved.icon}
      </span>
      <span className="bn-page-mention-title">{resolved.title}</span>
    </span>
  );
}

export function MathBlockPreview({ block }: { block: Record<string, unknown> }) {
  const latex = normalizeMathLatex(record(block.props).latex);
  const outputRef = useInertMathRender(latex, true);
  return (
    <figure className="bn-math-block" data-block-type="math" data-latex={latex} aria-label="数式">
      <div className="bn-math-display-static">
        {latex.trim() ? (
          <span ref={outputRef} className="bn-math-output" />
        ) : (
          <span className="bn-math-placeholder">空の数式</span>
        )}
      </div>
    </figure>
  );
}

export function InlineMathPreview({ props }: { props: Record<string, unknown> }) {
  const latex = normalizeMathLatex(props.latex);
  const outputRef = useInertMathRender(latex, false);
  return (
    <span className="bn-inline-math" data-inline-math="true" data-latex={latex}>
      {latex.trim() ? (
        <span ref={outputRef} className="bn-inline-math-output" />
      ) : (
        <span className="bn-inline-math-placeholder">数式</span>
      )}
    </span>
  );
}

export function SuggestionTextPreview({
  rawMark,
  children,
}: {
  rawMark: unknown;
  children: ReactNode;
}): ReactNode {
  const parsed = parseSuggestionMark(rawMark);
  if (!parsed) return children;
  if (parsed.kind === "insert") {
    return (
      <ins className="bn-suggestion-insert" data-suggestion-kind="insert">
        {children}
      </ins>
    );
  }
  return (
    <del className="bn-suggestion-delete" data-suggestion-kind="delete">
      {children}
    </del>
  );
}
