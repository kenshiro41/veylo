function attachmentId(field: string, value: unknown) {
  if ((field !== "url" && field !== "href") || typeof value !== "string") return;
  return /^(?:veylo-file:|#file=)([0-9a-f-]{36})$/u.exec(value)?.[1];
}

export function attachmentIds(blocks: unknown[]) {
  const ids = new Set<string>();
  const pending = [...blocks];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    for (const [field, child] of Object.entries(value)) {
      if (typeof child === "object" && child !== null) pending.push(child);
      const id = attachmentId(field, child);
      if (id) ids.add(id);
    }
  }
  return ids;
}
