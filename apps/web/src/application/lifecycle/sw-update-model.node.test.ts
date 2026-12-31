import { expect, it } from "vite-plus/test";
import {
  isValidGeneration,
  nextStateOnControllerSwitch,
  nextStateOnSaveSettled,
  nextStateOnWaiting,
  shouldAutoAlignController,
} from "@/application/lifecycle/sw-update-model";

const gen1 = "1111111111111111";
const gen2 = "2222222222222222";
const gen3 = "3333333333333333";

it("validates 16-char lowercase hex generation identifiers", () => {
  expect(isValidGeneration(gen1)).toBe(true);
  expect(isValidGeneration("abcdef0123456789")).toBe(true);
  expect(isValidGeneration("ABCDEF0123456789")).toBe(false);
  expect(isValidGeneration("1234")).toBe(false);
  expect(isValidGeneration(null)).toBe(false);
  expect(isValidGeneration(123)).toBe(false);
});

it("auto-aligns controller only when waiting worker matches the current document generation", () => {
  expect(
    shouldAutoAlignController({
      documentGeneration: gen2,
      controllerGeneration: gen1,
      waitingGeneration: gen2,
    }),
  ).toBe(true);
  expect(
    shouldAutoAlignController({
      documentGeneration: gen2,
      controllerGeneration: null,
      waitingGeneration: gen2,
    }),
  ).toBe(true);
  expect(
    shouldAutoAlignController({
      documentGeneration: gen2,
      controllerGeneration: gen2,
      waitingGeneration: gen2,
    }),
  ).toBe(false);
  expect(
    shouldAutoAlignController({
      documentGeneration: gen1,
      controllerGeneration: gen1,
      waitingGeneration: gen2,
    }),
  ).toBe(false);
  expect(
    shouldAutoAlignController({
      documentGeneration: null,
      controllerGeneration: gen1,
      waitingGeneration: gen2,
    }),
  ).toBe(false);
});

it("nextStateOnWaiting preserves dismissal only for the same waiting generation", () => {
  const initial = nextStateOnWaiting({ status: "idle" }, gen2);
  expect(initial).toStrictEqual({
    status: "available",
    targetGeneration: gen2,
    controllerSwitched: false,
    dismissed: false,
  });

  const dismissed = {
    status: "available" as const,
    targetGeneration: gen2,
    controllerSwitched: false,
    dismissed: true,
    deferredReason: "unsaved" as const,
  };
  expect(nextStateOnWaiting(dismissed, gen2)).toStrictEqual(dismissed);
  expect(nextStateOnWaiting(dismissed, gen3)).toStrictEqual({
    status: "available",
    targetGeneration: gen3,
    controllerSwitched: false,
    dismissed: false,
  });
  expect(
    nextStateOnWaiting(
      { status: "applying", targetGeneration: gen2, controllerSwitched: false },
      gen2,
    ),
  ).toStrictEqual({
    status: "applying",
    targetGeneration: gen2,
    controllerSwitched: false,
  });
});

it("nextStateOnControllerSwitch returns idle on matching document and prompts reload otherwise", () => {
  expect(
    nextStateOnControllerSwitch(
      { status: "available", targetGeneration: gen2, controllerSwitched: false, dismissed: true },
      { documentGeneration: gen2, controllerGeneration: gen2 },
    ),
  ).toStrictEqual({ status: "idle" });

  expect(
    nextStateOnControllerSwitch(
      {
        status: "available",
        targetGeneration: gen2,
        controllerSwitched: false,
        dismissed: true,
        deferredReason: "save-failed",
      },
      { documentGeneration: gen1, controllerGeneration: gen2 },
    ),
  ).toStrictEqual({
    status: "available",
    targetGeneration: gen2,
    controllerSwitched: true,
    dismissed: false,
    deferredReason: "save-failed",
  });
});

it("nextStateOnSaveSettled clears deferredReason only when unsaved and saveFailed clear", () => {
  const deferred = {
    status: "available" as const,
    targetGeneration: gen2,
    controllerSwitched: false,
    dismissed: false,
    deferredReason: "unsaved" as const,
  };
  expect(nextStateOnSaveSettled(deferred, { unsaved: 1, saveFailed: false })).toBe(deferred);
  expect(nextStateOnSaveSettled(deferred, { unsaved: 0, saveFailed: true })).toBe(deferred);
  expect(nextStateOnSaveSettled(deferred, { unsaved: 0, saveFailed: false })).toStrictEqual({
    status: "available",
    targetGeneration: gen2,
    controllerSwitched: false,
    dismissed: false,
  });
});
