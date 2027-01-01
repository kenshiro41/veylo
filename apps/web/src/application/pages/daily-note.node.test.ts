import { expect, it } from "vite-plus/test";
import { createItem } from "@veylo/core";
import { dailyTitle, defaultDailySettings, findDailyNote } from "./daily-note";

it("uses the local calendar day across midnight and leap days", () => {
  const date = new Date(2028, 1, 29, 23, 59);
  expect(dailyTitle(date, "YYYY-MM-DD")).toBe("2028-02-29");
  expect(dailyTitle(date, "YYYY年MM月DD日")).toBe("2028年02月29日");
  date.setMinutes(60);
  expect(dailyTitle(date, "YYYY/MM/DD")).toBe("2028/03/01");
});

it("prefers the configured parent and reuses moved or reformatted notes, excluding templates", () => {
  const date = new Date(2027, 0, 1);
  const other = { ...createItem(), title: "2027-01-01" };
  const target = { ...createItem(other.id), title: other.title };
  const settings = { ...defaultDailySettings, parentId: other.id };
  expect(findDailyNote([other, target], date, settings)).toBe(target);
  expect(findDailyNote([target], date, { ...defaultDailySettings, format: "YYYY/MM/DD" })).toBe(
    target,
  );
  expect(
    findDailyNote(
      [
        { ...target, template: true },
        { ...other, title: "2026-12-31" },
      ],
      date,
      settings,
    ),
  ).toBeUndefined();
});
