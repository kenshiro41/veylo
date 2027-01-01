import { expect, it } from "vite-plus/test";
import { createItem } from "@veylo/core";
import { pageFilterPredicate, parsePageQuery } from "./page-query";

it("keeps unknown or invalid tokens literal and combines exact tags with state filters", () => {
  const { search, filters } = parsePageQuery(
    'annual TAG:"Team Work" report tag:dev is:favorite is:locked from:2025-02-29 is:draft',
  );
  expect(search).toBe("annual report from:2025-02-29 is:draft");
  const matches = pageFilterPredicate(filters, new Set());
  const item = { ...createItem(), tags: ["team work", "Dev"], locked: true, favorite: true };
  expect(matches(item)).toBe(true);
  expect(matches({ ...item, tags: ["team work", "developer"] })).toBe(false);
  expect(matches({ ...item, tags: ["dev"] })).toBe(false);
  expect(matches({ ...item, locked: false })).toBe(false);
  expect(matches({ ...item, favorite: false })).toBe(false);
});

it("includes both local calendar days and requires a known saved revision", () => {
  const { filters } = parsePageQuery("from:2024-02-29 to:2024-03-01");
  const item = createItem();
  const matches = (time: number) => pageFilterPredicate(filters, new Set(), () => time)(item);
  const start = new Date(2024, 1, 29).getTime();
  const end = new Date(2024, 2, 2).getTime();
  expect(matches(start - 1)).toBe(false);
  expect(matches(start)).toBe(true);
  expect(matches(end - 1)).toBe(true);
  expect(matches(end)).toBe(false);
  expect(pageFilterPredicate(filters, new Set())(item)).toBe(false);
});

it("distinguishes local attachments from external links and unknown bodies", () => {
  const item = createItem();
  const attached = { ...item, blocks: [{ children: [{ href: "#file=" + crypto.randomUUID() }] }] };
  const external = { ...item, blocks: [{ props: { url: "https://example.org/image.png" } }] };
  for (const query of ["has:attachment", "no:attachment"]) {
    const { filters } = parsePageQuery(query);
    const matches = pageFilterPredicate(filters, new Set());
    expect(matches(attached)).toBe(query === "has:attachment");
    expect(matches(external)).toBe(query === "no:attachment");
    expect(pageFilterPredicate(filters, new Set([item.id]))(item)).toBe(false);
  }
});
