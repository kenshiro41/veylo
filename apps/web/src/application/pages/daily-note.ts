import * as v from "valibot";
import type { Item } from "@veylo/core";
import { idSchema } from "@veylo/shared";
import { STANDARD_PAGE_TEMPLATES } from "./standard-templates";

export const dailyFormats = ["YYYY-MM-DD", "YYYY/MM/DD", "YYYY年MM月DD日"] as const;
export const dailySettingsSchema = v.object({
  format: v.picklist(dailyFormats),
  parentId: v.nullable(idSchema),
  templateId: v.nullable(
    v.union([idSchema, v.picklist(STANDARD_PAGE_TEMPLATES.map(({ id }) => id))]),
  ),
});
export type DailySettings = v.InferOutput<typeof dailySettingsSchema>;
export const defaultDailySettings: DailySettings = {
  format: dailyFormats[0],
  parentId: null,
  templateId: null,
};

export function dailyTitle(date: Date, format: DailySettings["format"]) {
  return format
    .replace("YYYY", String(date.getFullYear()).padStart(4, "0"))
    .replace("MM", String(date.getMonth() + 1).padStart(2, "0"))
    .replace("DD", String(date.getDate()).padStart(2, "0"));
}

export function findDailyNote(items: Item[], date: Date, settings: DailySettings) {
  const titles = dailyFormats.map((format) => dailyTitle(date, format));
  const matches = items.filter((item) => !item.template && titles.includes(item.title));
  const title = dailyTitle(date, settings.format);
  return (
    matches.find((item) => item.title === title && item.parentId === settings.parentId) ??
    matches.find((item) => item.title === title) ??
    matches.at(0)
  );
}
