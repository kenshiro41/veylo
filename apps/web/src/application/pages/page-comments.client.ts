import * as v from "valibot";
import * as Y from "yjs";
import { idSchema } from "@veylo/shared";

export type CommentChange =
  | { type: "post"; text: string; threadId?: string }
  | { type: "resolve"; threadId: string; resolved: boolean }
  | { type: "delete"; threadId: string };

const messageSchema = v.object({
  id: idSchema,
  author: idSchema,
  text: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(4000)),
  created: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(8640000000000000)),
});
type Message = v.InferOutput<typeof messageSchema>;

function threadData(value: unknown) {
  if (!(value instanceof Y.Map)) return;
  const messages: unknown = value.get("messages");
  const resolved: unknown = value.get("resolved");
  if (messages instanceof Y.Array && typeof resolved === "boolean") return { messages, resolved };
}

export function readThreads(doc: Y.Doc) {
  const threads: { id: string; messages: Message[]; resolved: boolean }[] = [];
  for (const [id, value] of doc.getMap("comments")) {
    const thread = threadData(value);
    if (!thread || !v.is(idSchema, id)) continue;
    const messages = v.safeParse(v.array(messageSchema), thread.messages.toArray());
    if (messages.success && messages.output.length) {
      threads.push({ id, messages: messages.output, resolved: thread.resolved });
    }
  }
  return threads.toSorted(
    (a, b) => b.messages[0].created - a.messages[0].created || a.id.localeCompare(b.id),
  );
}

export function applyComment(doc: Y.Doc, change: CommentChange, author: string) {
  const threads = doc.getMap("comments");
  const thread = change.threadId === undefined ? undefined : threads.get(change.threadId);
  const data = threadData(thread);
  if (change.threadId !== undefined && !data) throw new Error("スレッドが見つかりません");
  if (change.type === "delete") {
    threads.delete(change.threadId);
    return;
  }
  if (change.type === "resolve") {
    if (thread instanceof Y.Map) thread.set("resolved", change.resolved);
    return;
  }
  if (data?.resolved) throw new Error("解決済みのスレッドです");
  const message = v.parse(messageSchema, {
    id: crypto.randomUUID(),
    author,
    text: change.text,
    created: Date.now(),
  });
  if (data) {
    data.messages.push([message]);
    return;
  }
  // Deleting the parent also hides concurrent replies from offline collaborators.
  const entry = new Y.Map();
  entry.set("resolved", false);
  entry.set("messages", Y.Array.from([message]));
  threads.set(crypto.randomUUID(), entry);
}
