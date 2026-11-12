import { zipSync, strToU8 } from "fflate";

export const rootName = `仕事 ${"a".repeat(32)}`;
export const childName = `子ページ ${"b".repeat(32)}`;
export const databaseName = `タスク ${"c".repeat(32)}`;
export const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);
export function notionZip() {
  return zipSync({
    [`${rootName}.md`]: strToU8(
      `# 仕事\n\n移行テストの本文\n\n[子ページ](${encodeURI(`${rootName}/${childName}.md`)})\n\n[資料](${encodeURI(`${rootName}/manual.pdf`)})\n\n[Notionの子ページ](https://www.notion.so/${"b".repeat(32)})\n`,
    ),
    [`${rootName}/${childName}.md`]: strToU8(
      `# 子ページ\n\n## 見出し\n\n- [x] 完了\n- [ ] 未完了\n\n1. 手順\n2. 次の手順\n\n\`\`\`ts\nconst answer = 42;\n\`\`\`\n\n| 列A | 列B |\n| --- | --- |\n| 値A | 値B |\n\n![画像](${encodeURI(`${childName}/image.png`)})\n\n[親ページ](../${encodeURI(rootName)}.md)\n`,
    ),
    [`${rootName}/${childName}/image.png`]: png,
    [`${rootName}/manual.pdf`]: strToU8("%PDF-1.4\nNotion attachment test\n%%EOF"),
    [`${rootName}/${databaseName}.csv`]: strToU8(
      '\uFEFF名前,説明\r\n"タスク, 1","一行目\n二行目"\r\n"引用符","a""b"\r\n',
    ),
    [`${rootName}/${databaseName}/記録 ${"d".repeat(32)}.md`]: strToU8(
      "# 記録\n\nデータベース内のページ\n",
    ),
  });
}
