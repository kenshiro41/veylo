import { expect, it } from "vite-plus/test";
import { computeCaretScrollDelta } from "@/ui/editor/use-keep-mobile-caret-visible.client";

it.for([
  {
    label: "caret comfortably inside visible band causes zero scroll",
    input: { caretTop: 160, caretBottom: 184, visibleTop: 52, visibleBottom: 400 },
    expected: 0,
  },
  {
    label: "caret overlapping mobile toolbar scrolls down by exact minimal clearance",
    input: { caretTop: 396, caretBottom: 420, visibleTop: 0, visibleBottom: 400, clearancePx: 10 },
    expected: 30,
  },
  {
    label: "caret hidden above sticky topbar scrolls up by exact minimal clearance",
    input: { caretTop: 36, caretBottom: 60, visibleTop: 52, visibleBottom: 400, clearancePx: 10 },
    expected: -26,
  },
  {
    label: "collapsed or invalid visible band returns zero instead of jumping",
    input: { caretTop: 100, caretBottom: 124, visibleTop: 300, visibleBottom: 280 },
    expected: 0,
  },
  {
    label: "very narrow visible band caps clearance to 25% of band height",
    input: {
      caretTop: 106,
      caretBottom: 118,
      visibleTop: 100,
      visibleBottom: 124,
      clearancePx: 20,
    },
    expected: 0,
  },
  {
    label: "non-finite caret coordinates return zero",
    input: {
      caretTop: Number.NaN,
      caretBottom: 180,
      visibleTop: 0,
      visibleBottom: 400,
    },
    expected: 0,
  },
  {
    label: "sub-pixel downward overlap below 1px threshold returns zero",
    input: {
      caretTop: 370,
      caretBottom: 390.4,
      visibleTop: 0,
      visibleBottom: 400,
      clearancePx: 10,
    },
    expected: 0,
  },
  {
    label: "sub-pixel upward overlap below 1px threshold returns zero",
    input: {
      caretTop: 9.6,
      caretBottom: 30,
      visibleTop: 0,
      visibleBottom: 400,
      clearancePx: 10,
    },
    expected: 0,
  },
])("computes minimal caret scroll delta: $label", ({ input, expected }) => {
  expect(computeCaretScrollDelta(input)).toBe(expected);
});
