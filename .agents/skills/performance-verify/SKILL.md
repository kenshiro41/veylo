---
name: performance-verify
description: "Veylo の性能・通信量・DB 読み書き・同期・UI の回帰をローカルで再現計測し、変更前後の比較と履歴を記録する。"
---

# 性能検証

性能の調査・改善・回帰検証時に使用する。実行環境の制約はルートの `AGENTS.md`、品質検証は `docs/VERIFICATION.md` を正本とする。

## 手順

1. **対象と合格条件を決める。** 変更領域、対象操作、比較元の commit、指標、維持すべき正しさ・セキュリティ・リアルタイム性を明確にする。既存 Issue の要求があれば優先する。
2. **計測対象を絞る。** `package.json` と `scripts/performance/` の該当スクリプトを確認する。既存のローカル workerd / Miniflare / D1 / DO / R2 と Chromium を使い、合成データで実行する。広範囲のベンチマークは影響範囲に応じて選ぶ。
3. **変更前後を同条件で測る。** 必要なら別 worktree を使用し、端末、ランタイム、データ件数、履歴数、端末数、遅延、モード、試行数をそろえる。ベンチマーク同士は順に実行し、出力を分けて保存する。小規模の動作確認から始め、必要な規模まで増やす。
4. **結果を評価する。** 正常応答だけでなく、復号・収束・欠落回復・冪等性・権限境界など対象の不変条件を確認する。計測不能な指標は未計測とし、推定と実測を分ける。
5. **履歴を記録する。** 対応 Issue / PR と下記の履歴に結果を残し、設計文書は恒久的な仕様・判断・制約に変化がある場合だけ更新する。

## ローカル計測

セットアップは `docs/VERIFICATION.md` に従う。ルートから実行する。

```sh
# 小規模の動作確認
PERF_ITEMS=10 PERF_DEVICES=1 PERF_SAMPLES=1 PERF_IDLE_MS=1000 bun run perf

# 同条件の比較用（before / after で別ファイルに保存）
PERF_MODE=timing bun run perf > /tmp/veylo-timing.json
PERF_MODE=profile bun run perf > /tmp/veylo-profile.json
```

`timing` は詳細観測の負荷を抑えた時間測定、`profile` はクエリ・通信・クライアント側などの詳細調査に使う。両モードの数値を直接比較しない。設定可能な `PERF_ITEMS`、`PERF_HISTORY`、`PERF_DEVICES`、`PERF_LATENCY_MS`、`PERF_IDLE_MS`、`PERF_SAMPLES` の許容値・既定値は `scripts/performance/run.ts` を参照する。通常の本番バンドルサイズは通常の `bun run build` の後に計測し、プロファイリング用ビルドと区別する。

対象別には、必要なビルド・前提を各スクリプトで確認して次の既存コマンドを使う。

| 対象                    | スクリプト                                                 |
| ----------------------- | ---------------------------------------------------------- |
| 選択購読・WS 配信       | `scripts/performance/selective-sync.ts`                    |
| 保存・再送              | `scripts/performance/sync-push.ts`                         |
| 差分取得                | `scripts/performance/sync-pull.ts`                         |
| D1 索引・履歴レイアウト | `scripts/performance/d1-indexes.ts` / `revision-layout.ts` |
| IndexedDB 履歴          | `scripts/performance/local-revisions.ts`                   |
| CRDT 圧縮・同期戦略     | `scripts/performance/crdt-sync-strategy.ts`                |

workerd を用いる対象スクリプトは `bun --preload ./scripts/bun-compat.ts scripts/performance/<file>.ts` で実行する。過去版向けの比較経路は現行コードとの整合性を確認してから使う。

評価指標は操作完了・HTTP 応答時間の分位、エラー率、D1 クエリ数・読取行・書込行・索引計画、Worker / DO 呼出数、WS 送受信・配信回数とバイト数、R2 操作、IndexedDB トランザクション、暗号処理、Long Task、React Commit、JS / CRDT サイズなどから選択する。JSON の集計定義は `scripts/performance/report.ts` と対象スクリプトを参照する。少数試行の p95 / p99 は最大値に近く、ノイズの影響を受ける。

## Cloudflare 実環境

通常の検証はローカルで完結させる。リモート実行は `AGENTS.md` の承認条件に従う。ローカルでは Cloudflare の実 CPU 上限・エッジ RTT・実課金指標を再現できないため、それらは未計測として扱う。

承認を得る前に、対象指標、検証用リソース、必要最小限のリクエスト・D1 読み書き・DO 実行時間・R2 操作、既存利用量と残余予算、停止条件、後始末を提示する。残余が不明・不足の場合はリモート負荷を発生させない。承認後も隔離された合成データ専用環境で少数の試行に限定し、予定量・残余予算を超える前に停止する。終了時に作成した検証用リソースを整理し、実際の使用量と残存リソースを報告する。

## 記録

`docs/performance-history/YYYY-MM-DD-<topic>.md` に計測単位で追記または新規作成する。同じ条件の再計測は同じ記録にまとめ、通常の仕様書へ数値を転記しない。履歴は Git 管理するが通常探索から除外される。比較に必要な場合は明示パスで参照する（例: `git ls-files docs/performance-history/`）。

- 比較元・比較先の commit SHA、実行日、OS / ランタイム / ブラウザ、ローカル・実環境の区別
- 実行コマンド、データ量、試行数、測定条件、合格条件
- 主要指標の実測値と増減、正しさ・回帰確認、未計測・失敗項目
- 必要な設計上の判断と Issue / PR の参照

合成データのみを使い、メモ本文・暗号文・鍵・資格情報・SQL パラメーター・実ログ原文を記録しない。生の JSON は必要に応じてローカルに保存し、永続的な履歴には機密を含まない再現可能な集計を残す。
