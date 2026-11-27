import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import { validationErrorMessage } from "@/application/validation-error.client";
import { itemSchema } from "@veylo/core";
import { workspaceNameSchema } from "@veylo/shared";

it("does not display raw validation input", () => {
  const result = v.safeParse(v.pipe(v.string(), v.regex(/^allowed$/)), "secret-value");
  if (result.success) throw new Error("Expected invalid data");
  expect(validationErrorMessage(result.issues[0].message)).toBe("入力データの形式が不正です");
});

it("keeps actionable validation messages authored by the application", () => {
  const result = v.safeParse(workspaceNameSchema, "");
  if (result.success) throw new Error("Expected invalid data");
  expect(validationErrorMessage(result.issues[0].message)).toBe("名前を入力してください");
  const tag = v.safeParse(itemSchema.pipe[1].entries.tags, ["a".repeat(41)]);
  if (tag.success) throw new Error("Expected invalid tag");
  expect(validationErrorMessage(tag.issues[0].message)).toBe(
    "タグ名は40文字以内で入力してください。",
  );
});
