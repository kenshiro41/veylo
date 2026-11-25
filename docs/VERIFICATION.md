# 品質検証と実行記録

このファイルは **検証コマンド・検証範囲・結果の記録方法** の正本です。過去の成功件数は当時のバージョンに対する記録であり、現在の `main` が全テストを通過する保証ではありません。個別のテスト障害はGitHub Issuesで管理します。

## 主な検証コマンド

ルートで依存をインストールし、必要なローカルDBマイグレーションを済ませます。ブラウザ/WebSocket/Cloudflareテストはローカルのポートを開ける実行環境が必要です。

| コマンド                              | 検証内容                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| `bun run check:structure`            | TS/TSX を含む機能ディレクトリの命名検査                                        |
| `bun run typecheck`                   | Bunによるstrict型検証                                                          |
| `bun run lint` / `bun run lint:types` | Oxlint（通常/型情報付き）                                                      |
| `bun run ci`                          | 構造・型・Lint・変異対象の整合性・運用テスト・実workerd/D1/R2/WS                     |
| `bun run test:coverage`               | Browser ModeのUnit/Integration/UIとカバレッジ基準                              |
| `bun run test:e2e`                    | 実Chromium・仮想WebAuthn認証器を用いたE2E                                      |
| `bun run test:pwa`                    | 本番ビルドとオフラインPWA（通常E2Eとは別）                                     |
| `bun run test:mutation --check`       | 全変異対象が現行実装に一意に一致することを確認                                 |
| `bun run test:mutation`               | 重要条件の変異テスト（対象・実行負荷に注意）                                   |
| `bun run perf`                        | 合成データの性能計測。詳細は[PERFORMANCE_BASELINE.md](PERFORMANCE_BASELINE.md) |

## テストの役割とツール選定

- Browser Mode は Web Crypto、IndexedDB、Yjs、UI の状態遷移を実 Chromium で検証します。API の入力・応答と D1 リポジトリの永続化は別の契約として検証します。`test:cloudflare` は実 workerd の D1、R2、WebSocket を、E2E は利用者の操作から永続化・再表示までを検証します。
- `@mizchi/mutator` 0.5.5 を Node 26、Vite+ 1.6、Vitest 5.1 で試しました。Chromium Browser Mode のベースラインは、アダプターが挿入する `setup.js` の読み込みで終了コード 4 になりました。このファイルは `node:fs` や `node:module` を必要とします。現行のブラウザテストと101件の意味的変異を使う `test:mutation` を継続します。 [mutator の対応ランナー](https://github.com/mizchi/mutator/blob/main/packages/cli/skills/mutator/references/runners.md)
- `fast-check` 4.10.2 を Browser Mode の開発依存に採用しました。`bun run test apps/web/src/application/pages/page-crdt.test.ts -t 'styled text and nested list'` は固定 seed 19 の40ケースで、旧形式から V2 へ変換して再読込した後の文字装飾と子リスト順序を確認します。一時コピーで子リストを逆順にする変更を入れると、既存の20件は通過し、このテストが子項目2件の反例を検出しました。失敗時は表示された `seed` と `path` を `fc.assert` のオプションに指定して再現できます。 [fast-check の再現手順](https://v4.fast-check.dev/docs/tutorials/quick-start/read-test-reports/)
- CRDT の破損・切断・サイズ超過・欠落履歴・配信順序と、同期失敗後の正常ページ・IndexedDB outbox・カーソルの保持や復帰は既存の決定的テストで確認します。入力の上限は暗号文とスナップショット状態で base64url 100万文字、復号した平文と V2 の展開後で 4 MiB です。生成テストは小さな有効ブロックに限定します。深い構造、型の衝突、展開時の CPU・メモリ消費を対象とする専用ファジング環境は、既存のサイズ制約と同期回復テストを確認したうえで、今回の採用範囲から外しました。 [CRDT の評価記録 #19](https://github.com/kenshiro41/veylo/issues/19)

## 結果を記録する際の必須情報

- 対象の **Git commit SHA / アプリversion / 実行日 / OS・Bun・Chromium版**
- コマンド・設定（件数、DB、認証器、環境変数）・成功/失敗/skip数・終了コード
- 実際のCloudflare本番、ローカルworkerd、モック、仮想認証器、実機Passkeyの区別
- 失敗の再現条件、既存Issueとの対応、新しく起票したIssue番号
- セキュリティとデータ保持では **失敗時のoutbox・暗号文・カーソル・鍵世代** も確認。機密情報や復号済み本文をログへ出力しない

テスト結果の発表時に「過去の監査で成功した」ことを、変更後にも成功すると読み替えません。各修正の実際の実行結果は対応するIssue・commitへ記録します。

## 既存の検証履歴

2026-11-17 / v0.1.57 に実施した規約/全体リファクタリング監査では、Unit/Integration/UI 646件、デプロイ25件、Cloudflare19件、E2E37件、PWA2件が成功し、変異検査96対象で91検出・等価5件でした。**これは現行版の合否ではありません。** 省略した当時のテスト表・個別改善記録・失敗履歴は[以前のVERIFICATION.md（固定コミット）](https://github.com/kenshiro41/veylo/blob/c9ca579266c958dcc8a28c8bd10702d1aaedbefb/docs/VERIFICATION.md)、[全体監査（固定コミット）](https://github.com/kenshiro41/veylo/blob/c9ca579266c958dcc8a28c8bd10702d1aaedbefb/docs/REFACTORING_AUDIT.md)から参照できます。

## 現在の未完了検証

- [#8 BlockNote関連E2E 6件](https://github.com/kenshiro41/veylo/issues/8)
- [#18 実Cloudflare・災害復旧・実機Passkeyの検証](https://github.com/kenshiro41/veylo/issues/18)

状態・優先度・対応結果の正本は[GitHub Issues](https://github.com/kenshiro41/veylo/issues)です。
