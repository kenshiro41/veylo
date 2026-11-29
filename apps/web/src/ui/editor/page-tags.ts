export function mergeTags(current: readonly string[], query: string): string[] {
  return Array.from(
    new Set([
      ...current,
      ...query
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean),
    ]),
  );
}
