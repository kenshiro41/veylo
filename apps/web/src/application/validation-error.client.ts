// Display only application-authored validation messages; library defaults may include input data.
const allowedValidationMessages = new Set([
  "タグ名は40文字以内で入力してください。",
  "タグは1ページにつき20個まで登録できます。不要なタグを削除してから追加してください。",
  "ページが大きすぎます。複数のページに分けてください。",
  "名前を入力してください",
  "名前は100文字以内にしてください",
]);

export function validationErrorMessage(message: string): string {
  return allowedValidationMessages.has(message) ? message : "入力データの形式が不正です";
}
