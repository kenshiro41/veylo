import { useLayoutEffect, useState } from "react";
import { canComment, commentWorkspace } from "@/application/pages/comment-access.client";
import { currentDirectory } from "@/application/pages/member-mention.client";
import type { PageDocument, PageSuggestion } from "@/application/pages/page-crdt.client";
import {
  pageDocument,
  pageSuggestions,
  reviewPageSuggestion,
  useVault,
} from "@/application/vault.client";
import { formatDateTime } from "@/ui/format-date-time";
import { run } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Dialog } from "@/ui/primitives/dialog.client";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "./page-suggestions.module.css";

export function useSuggestionMode(readOnly: boolean) {
  const [rawSuggestionMode, setSuggestionMode] = useState(false);
  const suggestionMode = !readOnly && rawSuggestionMode;
  const toggleSuggestionMode = () => setSuggestionMode((prev) => !prev);
  return { suggestionMode, toggleSuggestionMode };
}

function useLiveSuggestions(page: PageDocument): PageSuggestion[] {
  const [suggestions, setSuggestions] = useState<PageSuggestion[]>([]);
  useLayoutEffect(() => {
    const refresh = () => setSuggestions(pageSuggestions(page));
    const fragment = page.doc.getXmlFragment("body");
    fragment.observeDeep(refresh);
    refresh();
    return () => fragment.unobserveDeep(refresh);
  }, [page]);
  return suggestions;
}

function useSuggestionActions(pageId: string) {
  const workspace = useVault(commentWorkspace);
  const writable = useVault(canComment);
  const [open, setOpen] = useState(false);
  const page = workspace ? pageDocument(pageId) : undefined;
  const show = () => setOpen(true);
  const close = () => setOpen(false);
  return { workspace, writable, page, open, show, close };
}

export function SuggestionActions({
  pageId,
  readOnly,
  suggestionMode,
  onToggleSuggestionMode,
}: {
  pageId: string;
  readOnly: boolean;
  suggestionMode: boolean;
  onToggleSuggestionMode: () => void;
}) {
  const { workspace, writable, page, open, show, close } = useSuggestionActions(pageId);
  if (!workspace || !page) return null;
  return (
    <SuggestionActionsInner
      page={page}
      writable={writable && !readOnly}
      suggestionMode={suggestionMode}
      onToggleSuggestionMode={onToggleSuggestionMode}
      open={open}
      show={show}
      close={close}
    />
  );
}

function SuggestionActionsInner({
  page,
  writable,
  suggestionMode,
  onToggleSuggestionMode,
  open,
  show,
  close,
}: {
  page: PageDocument;
  writable: boolean;
  suggestionMode: boolean;
  onToggleSuggestionMode: () => void;
  open: boolean;
  show: () => void;
  close: () => void;
}) {
  const suggestions = useLiveSuggestions(page);
  const reviewLabel = suggestions.length > 0 ? `変更提案（${suggestions.length}件）` : "変更提案";
  return (
    <>
      {writable && (
        <IconButton
          name="suggest"
          size="row"
          label="提案モード"
          active={suggestionMode}
          aria-pressed={suggestionMode}
          onClick={onToggleSuggestionMode}
        />
      )}
      <IconButton
        name="checkList"
        size="row"
        label={reviewLabel}
        active={open || suggestions.length > 0}
        aria-haspopup="dialog"
        onClick={show}
      />
      {open && (
        <SuggestionDialog page={page} suggestions={suggestions} writable={writable} close={close} />
      )}
    </>
  );
}

function useBatchActions(page: PageDocument) {
  const acceptAll = () => run(() => reviewPageSuggestion(page, { decision: "accept" }));
  const rejectAll = () => run(() => reviewPageSuggestion(page, { decision: "reject" }));
  return { acceptAll, rejectAll };
}

function SuggestionDialog({
  page,
  suggestions,
  writable,
  close,
}: {
  page: PageDocument;
  suggestions: PageSuggestion[];
  writable: boolean;
  close: () => void;
}) {
  const { acceptAll, rejectAll } = useBatchActions(page);
  return (
    <Dialog title="変更提案" close={close}>
      {!suggestions.length && <p>変更提案はまだありません</p>}
      {suggestions.length > 0 && writable && (
        <div className={styles.batchActions}>
          <Button size="sm" variant="primary" label="すべて承認" onClick={acceptAll} />
          <Button size="sm" variant="destructive" label="すべて却下" onClick={rejectAll} />
        </div>
      )}
      {suggestions.map((suggestion) => (
        <SuggestionEntry
          key={suggestion.id}
          page={page}
          suggestion={suggestion}
          writable={writable}
        />
      ))}
    </Dialog>
  );
}

function useEntryActions(page: PageDocument, suggestionId: string) {
  const accept = () => run(() => reviewPageSuggestion(page, { decision: "accept", suggestionId }));
  const reject = () => run(() => reviewPageSuggestion(page, { decision: "reject", suggestionId }));
  return { accept, reject };
}

function SuggestionEntry({
  page,
  suggestion,
  writable,
}: {
  page: PageDocument;
  suggestion: PageSuggestion;
  writable: boolean;
}) {
  const directory = useVault(currentDirectory);
  const ownId = useVault((state) => state.accountId);
  const { accept, reject } = useEntryActions(page, suggestion.id);
  const authorLabel =
    suggestion.author === ownId
      ? "自分"
      : (directory?.members.get(suggestion.author)?.displayName ?? "メンバー");
  return (
    <section className={styles.entry} data-testid="suggestion-entry">
      <small className={styles.meta}>
        {authorLabel} · {formatDateTime(suggestion.createdAt)}
      </small>
      <div className={styles.diff}>
        {suggestion.deletedText && <del className={styles.deleted}>{suggestion.deletedText}</del>}
        {suggestion.insertedText && (
          <ins className={styles.inserted}>{suggestion.insertedText}</ins>
        )}
      </div>
      {writable && (
        <div className={styles.actions}>
          <Button size="sm" variant="primary" label="承認" onClick={accept} />
          <Button size="sm" label="却下" onClick={reject} />
        </div>
      )}
    </section>
  );
}
