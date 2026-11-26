# Issue #29: 大規模ブラウザー計測（1万ページ）の検索タイムアウト解消と失敗時集計出力

- 関連 Issue: [#29 [P3][Perf] 大規模ブラウザー計測で同期後の一覧検索がタイムアウトする](https://github.com/kenshiro41/veylo/issues/29)
- 実行日: 2026-11-26
- 基準コミット（計測時 `HEAD`）: `94a7b8f4b8c2b79df9e0fa0a7d7b768edcb9e249`（修正後の計測スクリプトを適用して計測）
- 実行環境: Linux x64 / Bun `1.4.5` / Chromium `159.0.8154.6` / ローカル workerd・Miniflare D1・Durable Objects・WebSocket（Cloudflare 本番エッジの CPU 上限・RTT・課金指標は本検証の対象外・未計測）

## 原因と対応

1. **一覧検索の 30 秒タイムアウト（`memoList`）**
   - `initialSync`（10,999 イベント）と `deltaSync100`（100 イベント）の完了後、アプリ自体は正常に解除され `<input aria-label="ページを検索">` も可視状態で存在する一方、`<nav class="page-tree">` 内に 10,000 個の `<button class="page-link">` が描画される。
   - Playwright の文書全体に対する `page.getByLabel("ページを検索")`（`internal:label`）は `querySelectorAll("*")` で全要素を走査し、`aria-label` / `aria-labelledby` を持たないラベル対象要素（10,000 個の `<button>` を含む）ごとに `element.labels` を評価する。Blink 側の `HTMLButtonElement.labels` 計算および DOM 変更による `LabelsNodeList` キャッシュ無効化により、1 回の探索で十数秒〜O(N²) の負荷が発生し、30 秒アクションタイムアウトや遅延計測の汚染を引き起こしていた（同様の文書全体 `page.getByLabel("ページタイトル")` も対象）。
   - `scripts/performance/run.ts` の検索欄・タイトル欄のロケーターをそれぞれ `.sidebar-header` / `main` スコープへ限定した。また、10,000 ページ規模の `profile` モードで `initialSync` 等が 120 秒を超える場合に対応するため、`scripts/performance/browser.ts` の `synced` にタイムアウト引数を追加し、`PERF_ITEMS >= 10000` では 300 秒を設定した。
2. **失敗時の部分集計 JSON の保持**
   - `scripts/performance/report.ts` に `buildReport` / `firstErrorLine` / `FailureSummary` を追加し、`scripts/performance/run.ts` で検証済み操作（`initialSync` / `deltaSync100` の件数検証を含む）ごとに結果配列へ逐次記録し、試行途中で失敗した場合も検証済み操作の `summary` と `completedSamples`・`failure` を標準出力へ JSON 出力するようにした（正常終了時の出力形式は不変）。

## 計測条件・再現コマンド

```sh
VEYLO_PERFORMANCE=1 bun run build >&2
PERF_ITEMS=10000 PERF_HISTORY=1000 PERF_DEVICES=3 PERF_SAMPLES=1 PERF_IDLE_MS=1000 PERF_MODE=profile \
  bun --preload ./scripts/bun-compat.ts scripts/performance/run.ts > /tmp/veylo-issue29-10k.json
```

- 合成データ: 10,000 ページ、対象ページの追加履歴 999 版（初回同期合計 10,999 イベント）、差分同期 100 イベント、3 端末、追加 HTTP 遅延 0 ms、無操作区間 1,000 ms、1 試行、`profile` モード。
- 合格条件: `initialSync`（10,999 イベント）と `deltaSync100`（100 イベント）のカーソル数一致に加え、`memoList` を含む全操作がタイムアウトせず完走し、失敗フラグなしで集計 JSON を出力すること。

## 実測結果（修正後・1 試行 `profile` モード）

| 操作                 | 経過時間 (ms) | HTTP 件数 (失敗) | D1 文 / 読取行 / 書込行 | WS 送信 / 受信 / バイト | 備考                                                  |
| -------------------- | ------------: | ---------------: | ----------------------: | ----------------------: | ----------------------------------------------------- |
| `firstStartup`       |         926.6 |            1 (1) |               0 / 0 / 0 |               0 / 0 / 0 | 初回起動時の未認証 `/api/me` 401 を 1 件計上          |
| `unlock`             |         489.6 |            0 (0) |               0 / 0 / 0 |               0 / 0 / 0 | LongTask 2 件 (320 ms)                                |
| `initialSync`        |      79,342.7 |            1 (0) |        128 / 67,906 / 0 |   114 / 114 / 8,081,830 | 10,999 イベント照合、LongTask 6 件 (4,339 ms)         |
| `deltaSync100`       |       1,687.3 |            2 (0) |             8 / 631 / 0 |          2 / 2 / 73,223 | 100 イベント照合                                      |
| `memoList`           |       1,066.5 |            0 (0) |               0 / 0 / 0 |               0 / 0 / 0 | LongTask 2 件 (612 ms)、ReactCommit 2 件 (161 ms)     |
| `openMemo`           |       2,237.7 |            0 (0) |              2 / 26 / 0 |             2 / 2 / 494 | LongTask 2 件 (1,860 ms)、ReactCommit 4 件 (1,188 ms) |
| `saveMemo`           |       1,638.6 |            0 (0) |              2 / 12 / 5 |           1 / 1 / 1,717 | `yjsSnapshotBytes`: 311 B                             |
| `continuousTyping`   |       2,884.2 |            0 (0) |              4 / 22 / 8 |           2 / 2 / 3,827 | `yjsSnapshotBytes`: 416 B                             |
| `idle`               |       1,000.2 |            0 (0) |               0 / 0 / 0 |               0 / 0 / 0 | 待機 1,000 ms                                         |
| `fanoutSave`         |       1,654.7 |            0 (0) |              3 / 18 / 4 |           3 / 1 / 2,226 | 2 peer への配信確認                                   |
| `websocketReconnect` |      20,302.5 |            0 (0) |              8 / 39 / 0 |           3 / 3 / 1,368 | DO eviction 後の再接続・同期確認                      |
| `offlineRecovery`    |       1,821.1 |            0 (0) |              8 / 21 / 4 |           3 / 3 / 2,515 | オフライン編集の復帰・同期確認                        |
| `concurrentEdit`     |       2,679.0 |            0 (0) |             11 / 90 / 8 |          6 / 4 / 23,052 | 2 端末同時編集の収束確認                              |
| `secondTab`          |         865.2 |            2 (0) |               5 / 6 / 0 |               0 / 0 / 0 | 2 タブ排他ロック確認                                  |

- 失敗時集計の回帰確認: `scripts/performance/report.test.ts`（5 件合格）および実スクリプト失敗時の JSON 出力（`completedSamples`・`failure`・検証済み `summary` 出力と終了コード 1）を確認した。
