import { type ChangeEvent, type SubmitEvent, useLayoutEffect, useState } from "react";
import { canComment, commentWorkspace } from "@/application/pages/comment-access.client";
import { currentDirectory } from "@/application/pages/member-mention.client";
import type { PageDocument } from "@/application/pages/page-crdt.client";
import { changePageComment, pageDocument, pageThreads, useVault } from "@/application/vault.client";
import { formatDateTime } from "@/ui/format-date-time";
import { run, useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Dialog } from "@/ui/primitives/dialog.client";
import { Field } from "@/ui/primitives/field.client";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "./page-comments.module.css";

type Thread = ReturnType<typeof pageThreads>[number];

function useCommentAction() {
  const workspace = useVault(commentWorkspace);
  const writable = useVault(canComment);
  const [open, setOpen] = useState(false);
  const show = () => setOpen(true);
  const close = () => setOpen(false);
  return { workspace, writable, open, show, close };
}

export function CommentAction({ pageId, readOnly }: { pageId: string; readOnly: boolean }) {
  const { workspace, writable, open, show, close } = useCommentAction();
  if (!workspace) return null;
  return (
    <>
      <IconButton
        name="comment"
        label="ページコメント"
        size="row"
        aria-haspopup="dialog"
        onClick={show}
      />
      {open && (
        <CommentDialog page={pageDocument(pageId)} writable={writable && !readOnly} close={close} />
      )}
    </>
  );
}

function CommentDialog({
  page,
  writable,
  close,
}: {
  page: PageDocument;
  writable: boolean;
  close: () => void;
}) {
  const [threads, setThreads] = useState<Thread[]>([]);
  useLayoutEffect(() => {
    const refresh = () => setThreads(pageThreads(page));
    const comments = page.doc.getMap("comments");
    comments.observeDeep(refresh);
    refresh();
    return () => comments.unobserveDeep(refresh);
  }, [page]);
  return (
    <Dialog title="ページコメント" close={close}>
      {writable && <Composer page={page} />}
      {!threads.length && <p>コメントはまだありません</p>}
      {threads.map((thread) => (
        <CommentThread key={thread.id} page={page} thread={thread} writable={writable} />
      ))}
    </Dialog>
  );
}

function useComposer(page: PageDocument, threadId?: string) {
  const [text, setText] = useState("");
  const { busy, perform } = useAsyncAction();
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!text.trim()) return;
    return perform(() => {
      const saving = changePageComment(page, { type: "post", threadId, text });
      // The live document owns the post now, including retries after a storage failure.
      setText("");
      return saving;
    });
  };
  const edit = (event: ChangeEvent<HTMLTextAreaElement>) => setText(event.currentTarget.value);
  return { submit, edit, text, busy };
}

function Composer({ page, threadId }: { page: PageDocument; threadId?: string }) {
  const { submit, edit, text, busy } = useComposer(page, threadId);
  return (
    <form onSubmit={submit}>
      <Field label={threadId ? "返信内容" : "新しいコメント"}>
        <textarea rows={2} maxLength={4000} value={text} disabled={busy} onChange={edit} />
      </Field>
      <Button
        type="submit"
        label={threadId ? "返信を送信" : "投稿"}
        variant="primary"
        disabled={!text.trim()}
        busy={busy}
      />
    </form>
  );
}

function useThreadActions(page: PageDocument, thread: Thread) {
  const [action, setAction] = useState<"reply" | "delete">();
  const { id: threadId, resolved } = thread;
  const toggleReply = () => setAction(action === "reply" ? undefined : "reply");
  const cancel = () => setAction(undefined);
  const remove = () => run(() => changePageComment(page, { type: "delete", threadId }));
  const confirmDelete = () => setAction("delete");
  const resolve = () =>
    run(() => changePageComment(page, { type: "resolve", threadId, resolved: !resolved }));
  return { action, toggleReply, cancel, remove, confirmDelete, resolve };
}

function CommentThread({
  page,
  thread,
  writable,
}: {
  page: PageDocument;
  thread: Thread;
  writable: boolean;
}) {
  const directory = useVault(currentDirectory);
  const ownId = useVault((state) => state.accountId);
  const { id: threadId, resolved } = thread;
  const { action, toggleReply, cancel, remove, confirmDelete, resolve } = useThreadActions(
    page,
    thread,
  );
  return (
    <section className={styles.thread}>
      {resolved && <strong>解決済み</strong>}
      {thread.messages.map(({ id, text, author, created }) => (
        <div key={id} className={styles.message}>
          <small>
            {author === ownId
              ? "自分"
              : (directory?.members.get(author)?.displayName ?? "メンバー")}{" "}
            · {formatDateTime(created)}
          </small>
          <p>{text}</p>
        </div>
      ))}
      {writable && (
        <>
          <div className={styles.actions}>
            {!resolved && (
              <Button
                size="sm"
                label={action === "reply" ? "返信を閉じる" : "返信"}
                onClick={toggleReply}
              />
            )}
            <Button size="sm" label={resolved ? "未解決に戻す" : "解決"} onClick={resolve} />
            {action === "delete" ? (
              <>
                <Button size="sm" label="キャンセル" onClick={cancel} />
                <Button size="sm" variant="destructive" label="返信も含めて削除" onClick={remove} />
              </>
            ) : (
              <Button size="sm" label="スレッドを削除" onClick={confirmDelete} />
            )}
          </div>
          {!resolved && action === "reply" && <Composer page={page} threadId={threadId} />}
        </>
      )}
    </section>
  );
}
