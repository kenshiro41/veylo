# 品質検証と実行記録

このファイルは **検証コマンド・検証範囲・結果の記録方法** の正本です。過去の成功件数は当時のバージョンに対する記録であり、現在の `main` が全テストを通過する保証ではありません。個別のテスト障害はGitHub Issuesで管理します。

## 主な検証コマンド

ルートで依存をインストールし、必要なローカルDBマイグレーションを済ませます。ブラウザ/WebSocket/Cloudflareテストはローカルのポートを開ける実行環境が必要です。

| コマンド                              | 検証内容                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| `bun run typecheck`                   | Bunによるstrict型検証                                                          |
| `bun run lint` / `bun run lint:types` | Oxlint（通常/型情報付き）                                                      |
| `bun run ci`                          | 型・Lint・運用テスト・実workerd/D1/R2/WS                                       |
| `bun run test:coverage`               | Browser ModeのUnit/Integration/UIとカバレッジ基準                              |
| `bun run test:e2e`                    | 実Chromium・仮想WebAuthn認証器を用いたE2E                                      |
| `bun run test:pwa`                    | 本番ビルドとオフラインPWA（通常E2Eとは別）                                     |
| `bun run test:mutation --check`       | 登録済み変異対象と現行実装の一致確認                                           |
| `bun run test:mutation`               | 重要条件の変異テスト（対象・実行負荷に注意）                                   |
| `bun run perf`                        | 合成データの性能計測。詳細は[PERFORMANCE_BASELINE.md](PERFORMANCE_BASELINE.md) |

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
- [#13 ワークスペース設定UIテストのタイムアウト](https://github.com/kenshiro41/veylo/issues/13)
- [#14 カバレッジ閾値未達](https://github.com/kenshiro41/veylo/issues/14)
- [#18 実Cloudflare・災害復旧・実機Passkeyの検証](https://github.com/kenshiro41/veylo/issues/18)
- [#19 Yjs/BlockNote入力のfuzz検証](https://github.com/kenshiro41/veylo/issues/19)

この一覧は2026-11-23時点の関連Issueへの入口です。状態・優先度・対応結果の正本は[GitHub Issues](https://github.com/kenshiro41/veylo/issues)です。
