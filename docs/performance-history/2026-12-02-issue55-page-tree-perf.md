# Issue #55: 大規模ページ一覧の描画・検索の最適化

- 関連 Issue: [#55 [P2][Perf] 大規模ページ一覧の描画・検索のボトルネックを実測して最適化する](https://github.com/kenshiro41/veylo/issues/55)
- 実行日: 2026-12-02
- 基準コミット（Before 計測）: `f31baac81c8e506690b2926b2561c8705f9c71fe`（アプリ版数 `0.1.105`。After 計測は同コミット上に Issue #55 の変更を適用したローカル作業ツリーで実施）
- 実行環境: Linux `x64` / Bun `1.4.5` / Chromium `159.0.8154.6` / ローカル `workerd`（Miniflare）。ネットワーク隔離サンドボックス上のローカル計測であり、Cloudflare 本番エッジ・リモート D1/R2 通信遅延は未計測。

## 実測で特定したボトルネック

1. **非仮想化 DOM による大量ノード構築・スタイル再計算・レイアウト**
   - 従来の `PageTree` は `orderedPages(treeItems)` の全件を一度に DOM へ出力していたため、`10,000` ページ時に `59,205` DOM ノード（`page-link` `10,000` 個）が生成され、初期表示 `1,888.3 ms`（Long Task `2,039 ms`）、検索解除 `2,084.0 ms`（Long Task `2,081 ms`）、オフスクリーン選択 `1,052.6 ms`、リスト全スクロール `833.6 ms`（Long Task `10` 回 / `693 ms`）と強いボトルネックになっていた。
2. **一覧再描画・フィルタごとの反復走査と本文全文再抽出**
   - `orderedPages` + `ancestors`（各行ごとの親辿り）+ 全件 `.map`、および検索語入力・絞込のたびに全 `Item.blocks` を再帰走査して文字列結合・`.toLowerCase()` する処理が重なっていた（`10,000` ページでの `microProfile` 検索 `10.6 ms` / 2 回目も `9.3 ms`、検索時 `ReactCommit` `15.2〜23.8 ms`）。
   - `SidebarTags` 向けの `sortedTags(state.items)` もレンダーごとに全アイテムのタグ集合を再生成していた。

## 対応内容

1. **解除中メモリ限定 `PageSearchIndex`（`apps/web/src/application/pages/page-search.client.ts`, `vault-state.client.ts`, `vault-core.client.ts`, `vault-runtime.client.ts`, `vault-reading.client.ts`, `page-refresh.client.ts`, `vault.client.ts`）**
   - `VaultRuntime` 内に `PageSearchIndex`（`Map<string, { item: Item; text: string }>`）を保持し、初回検索時に抽出した小文字化全文を `Item` オブジェクト参照一致（`cached.item === item`）の間だけ再利用。
   - ローカル編集（`save`）、差分同期・一括更新（`runFullRefresh` / `applyIncrementalIds`）、未取得本文到着（`uncachedPages` 更新）、ページ削除（`recordLocalSave` / `applyIncrementalIds` / `pruneVaultPageSearch`）で参照差し替え・`delete`・`prune` が即時効き、ロック・`clearPages()`・`closeStore()`・`phase !== "open"`・ワークスペース/アカウント切替で確実に `clear()` する（IndexedDB/QueryCache/SSR/外部送信には一切載せない）。
2. **単一走査ツリー投影と線形可視フィルタ（`apps/web/src/ui/pages/page-tree-model.ts`）**
   - `buildPageTree` で `orderedPages` 互換の深さ優先順・`depth`・`hasChildren`・`pageById`・`childrenByParent` を一度に構築。
   - `filterVisibleNodes` は未絞り込み・未折りたたみ時にゼロアロケーションで `model.nodes` を返し、折りたたみ時は `hiddenAboveDepth` により O(N) で配下をスキップ。
3. **既存スクロール領域を保つ軽量ウィンドウ描画（`apps/web/src/ui/pages/page-tree-window.ts`, `page-tree.client.tsx`, `page-tree.module.css`）**
   - `veylo-sidebar.spec.ts` の `nav[aria-label="ページ一覧"]` / `[data-testid="sidebar-scroll"]` 契約とモバイル `44px` タップ高さ・動的テキストサイズを崩さないよう、新規ライブラリや内側スクロールコンテナを増やさず、表示対象 `100` 件超でウィンドウ描画（`OVERSCAN = 15`, `WINDOW_STEP = 5`, 初回 `60` 行、実測 `.entry` 高さ＋`gap` から行ピッチを動的計測）を有効化。
   - 折りたたみ行のみ行 viewModel を生成する前に `.slice(start, end)` し、検索時は先頭へ即リセット、オフスクリーン選択時は対象行をビューポートへスクロール。`useCollapsedReveal` の未折りたたみ時不要再描画抑制と `window` `dragend` クリーンアップも追加。
4. **`WeakMap` による `sortedTags` メモ化（`apps/web/src/ui/hooks/use-vault-selector.ts`）**
   - `Item[]` 参照単位の `WeakMap` キャッシュと空配列共有（`EMPTY_TAGS`）により、ロック時の破棄漏れなしで再描画コストを削減。

## 計測条件・再現コマンド

### 1. PageTree UI・検索集中ハーネス（`1,000` / `10,000` ページ × 各 `5` 回）

```sh
bun --preload ./scripts/bun-compat.ts scripts/performance/page-tree.ts
```

- 実装: `scripts/performance/page-tree.ts` / `scripts/performance/page-tree-harness.tsx`（本番互換の Vite + `react({ compiler: true })` + `react-dom/profiling` + 実 `@/styles.css` + CSS Modules を Chromium 上で実行、`--js-flags=--expose-gc` 有効）。
- 合成データ: 4 階層（Root / Child / Grandchild / Leaf）の決定論的階層ページ `1,000` 件および `10,000` 件（各本文ブロック・タグ・表示可能添付ブロックを含む）。
- 分離計測: Playwright 側ロケータ全走査コストや同期・復号・BlockNote 起動を含まない純粋な一覧描画・検索・選択・スクロール・ロック破棄を計測（待機は 2 rAF 境界約 `33 ms` を含む）。

### 2. ローカル実アプリ統合スイート（`1,000` ページ × `3` 回）

```sh
XDG_CONFIG_HOME=/tmp/xdg-config PERF_ITEMS=1000 PERF_DEVICES=1 PERF_SAMPLES=3 PERF_IDLE_MS=1000 PERF_MODE=timing bun run perf
XDG_CONFIG_HOME=/tmp/xdg-config PERF_ITEMS=1000 PERF_DEVICES=1 PERF_SAMPLES=3 PERF_IDLE_MS=1000 PERF_MODE=profile bun run perf
```

- 対象外・未計測: Cloudflare Workers 本番エッジ・リモート D1/R2 通信遅延、`10,000` ページでの `bun run perf` フル同期ラン（単一プロセス時間予算外のため UI ハーネスで `10,000` ページを分離検証）、実機スクリーンリーダー・実タッチ端末での手動操作確認。
- 補足: `scripts/performance/{runtime,browser,run}.ts` を現行の復旧キー解除フロー（Passkey-First 導線）へ追従させ、`openBrowser()` にサンドボックス（OS `navigator.onLine === false` 時のみ動作）のオンラインイベント補完を追加した上で Before/After を同一条件で計測。

## 実測結果（Before / After 比較）

### A. PageTree 集中ハーネス: `1,000` ページ（5 回試行 p50）

| 操作                  | 指標                            |          Before (`f31baac`) |                     After |                      変化 |
| --------------------- | ------------------------------- | --------------------------: | ------------------------: | ------------------------: |
| `initialMount`        | 経過時間 p50 / ReactCommit      |      `231.7 ms` / `44.4 ms` |     `97.1 ms` / `31.2 ms` |       `-58.1%` / `-29.7%` |
|                       | Long Task 回数 / 時間 p50       |              `2` / `252 ms` |            `1` / `118 ms` |               `-53.2%` ms |
|                       | DOM ノード / `page-link`        |           `5,925` / `1,000` |              `363` / `60` |       `-93.9%` / `-94.0%` |
|                       | JS Heap p50                     |   `7.72 MB` (`7,724,060 B`) | `6.09 MB` (`6,086,244 B`) |                  `-21.2%` |
| `searchTitle`         | 経過時間 p50 / ReactCommit      |        `30.1 ms` / `2.5 ms` |      `29.4 ms` / `2.8 ms` |   `searchIndexSize: 1000` |
| `searchBodyCold`      | 経過時間 p50 / ReactCommit      |        `33.2 ms` / `2.7 ms` |      `33.2 ms` / `0.8 ms` |      ReactCommit `-70.4%` |
| `searchBodyRefine`    | 経過時間 p50 / ReactCommit      |        `33.3 ms` / `2.1 ms` |      `33.3 ms` / `0.5 ms` |      ReactCommit `-76.2%` |
| `searchTag`           | 経過時間 p50 / ReactCommit      |        `33.3 ms` / `2.3 ms` |      `33.2 ms` / `1.2 ms` |      ReactCommit `-47.8%` |
| `searchNoMatch`       | 経過時間 p50 / ReactCommit      |        `33.4 ms` / `1.5 ms` |      `33.2 ms` / `0.5 ms` |      ReactCommit `-66.7%` |
| `searchClear`         | 経過時間 p50 / ReactCommit      |      `183.1 ms` / `21.7 ms` |      `33.1 ms` / `2.6 ms` |       `-81.9%` / `-88.0%` |
|                       | Long Task 回数 / 時間 p50       |              `1` / `170 ms` |              `0` / `0 ms` |            Long Task 解消 |
| `selectOffscreenPage` | 経過時間 p50 / Long Task        | `116.2 ms` / `1` (`101 ms`) |  `33.3 ms` / `0` (`0 ms`) | `-71.3%` / Long Task 解消 |
|                       | 選択行のビューポート内表示      |      `false` (`5/5` 未追従) |       `true` (`5/5` 追従) |                視認性改善 |
| `scrollList`          | `maxScroll` / `page-link` 上限  |          `33,865` / `1,000` |           `33,865` / `60` |    全長一致・`-94.0%` DOM |
|                       | 経過時間 p50 / step p50         |      `366.7 ms` / `32.9 ms` |    `366.6 ms` / `33.3 ms` |        Long Task `0` 維持 |
| `lockCleanup`         | JS Heap p50 / `searchIndexSize` |               `5.55 MB` / — |           `5.62 MB` / `0` |  破棄後 DOM `0`・索引 `0` |

### B. PageTree 集中ハーネス: `10,000` ページ（5 回試行 p50）

| 操作                  | 指標                            |          Before (`f31baac`) |                       After |                                変化 |
| --------------------- | ------------------------------- | --------------------------: | --------------------------: | ----------------------------------: |
| `initialMount`        | 経過時間 p50 / ReactCommit      |   `1,888.3 ms` / `231.0 ms` |       `92.9 ms` / `32.4 ms` |        `-95.1%`（約 20x）/ `-86.0%` |
|                       | Long Task 回数 / 時間 p50       |            `2` / `2,039 ms` |              `1` / `288 ms` |                         `-85.9%` ms |
|                       | DOM ノード / `page-link`        |         `59,205` / `10,000` |                `363` / `60` |                 `-99.4%` / `-99.4%` |
|                       | JS Heap p50                     | `32.47 MB` (`32,472,872 B`) | `13.17 MB` (`13,171,412 B`) |                            `-59.4%` |
| `searchTitle`         | 経過時間 p50 / ReactCommit      |      `127.8 ms` / `18.9 ms` |       `29.5 ms` / `16.2 ms` | `-76.9%` / `searchIndexSize: 10000` |
|                       | Long Task 回数 / 時間 p50       |              `1` / `126 ms` |                `0` / `0 ms` |                      Long Task 解消 |
| `searchBodyCold`      | 経過時間 p50 / ReactCommit      |       `28.8 ms` / `22.5 ms` |        `33.3 ms` / `3.0 ms` |                ReactCommit `-86.7%` |
| `searchBodyRefine`    | 経過時間 p50 / ReactCommit      |       `33.2 ms` / `15.2 ms` |        `33.2 ms` / `3.0 ms` |                ReactCommit `-80.3%` |
| `searchTag`           | 経過時間 p50 / ReactCommit      |       `33.2 ms` / `23.8 ms` |        `33.1 ms` / `2.4 ms` |                ReactCommit `-89.9%` |
| `searchNoMatch`       | 経過時間 p50 / ReactCommit      |       `33.2 ms` / `12.9 ms` |        `33.3 ms` / `1.8 ms` |                ReactCommit `-86.0%` |
| `searchClear`         | 経過時間 p50 / ReactCommit      |   `2,084.0 ms` / `162.1 ms` |        `33.2 ms` / `2.5 ms` |        `-98.4%`（約 63x）/ `-98.5%` |
|                       | Long Task 回数 / 時間 p50       |            `1` / `2,081 ms` |                `0` / `0 ms` |                      Long Task 解消 |
|                       | JS Heap p50                     | `33.98 MB` (`33,976,972 B`) | `14.99 MB` (`14,992,520 B`) |                            `-55.9%` |
| `selectOffscreenPage` | 経過時間 p50 / ReactCommit      |    `1,052.6 ms` / `42.3 ms` |        `33.4 ms` / `3.6 ms` |                 `-96.8%` / `-91.5%` |
|                       | Long Task 回数 / 時間 p50       |            `1` / `1,056 ms` |                `0` / `0 ms` |                      Long Task 解消 |
|                       | 選択行のビューポート内表示      |      `false` (`5/5` 未追従) |         `true` (`5/5` 追従) |                          視認性改善 |
| `scrollList`          | `maxScroll` / `page-link` 上限  |        `340,709` / `10,000` |            `340,709` / `60` |              全長一致・`-99.4%` DOM |
|                       | 経過時間 p50 / step p50         |      `833.6 ms` / `78.6 ms` |      `366.7 ms` / `33.3 ms` |         `-56.0%` / 2 rAF 下限へ短縮 |
|                       | Long Task 回数 / 時間 p50       |             `10` / `693 ms` |                `0` / `0 ms` |               Long Task 10 回全解消 |
| `lockCleanup`         | 経過時間 p50 / Long Task        | `128.5 ms` / `1` (`123 ms`) |    `33.3 ms` / `0` (`0 ms`) |           `-74.1%` / Long Task 解消 |
|                       | JS Heap p50 / `searchIndexSize` |              `11.48 MB` / — |            `11.97 MB` / `0` |            破棄後 DOM `0`・索引 `0` |

### C. 実アプリ統合ベンチ (`bun run perf`, `1,000` ページ × `3` 回)

| モード    | 操作          | 指標                           |      Before (`f31baac`) |                   After |                変化 |
| --------- | ------------- | ------------------------------ | ----------------------: | ----------------------: | ------------------: |
| `timing`  | `memoList`    | latency p50 / p95              | `182.9 ms` / `185.4 ms` |   `55.0 ms` / `68.9 ms` | `-69.9%` / `-62.8%` |
|           | `openMemo`    | latency p50 / p95              | `388.9 ms` / `538.9 ms` | `105.4 ms` / `125.2 ms` | `-72.9%` / `-76.8%` |
| `profile` | `memoList`    | latency p50 / ReactCommit 合計 |  `194.1 ms` / `26.2 ms` |    `38.0 ms` / `4.2 ms` | `-80.4%` / `-84.0%` |
|           |               | Long Task 回数 / 合計          |          `3` / `393 ms` |            `0` / `0 ms` |      Long Task 解消 |
|           | `openMemo`    | latency p50 / ReactCommit 合計 | `380.9 ms` / `721.5 ms` |   `82.8 ms` / `87.8 ms` | `-78.3%` / `-87.8%` |
|           |               | Long Task 回数 / 合計          |          `3` / `915 ms` |            `0` / `0 ms` |      Long Task 解消 |
|           | `initialSync` | Long Task 回数 / 合計          |        `9` / `1,242 ms` |          `3` / `282 ms` | `-66.7%` / `-77.3%` |
|           |               | ReactCommit 合計               |              `510.9 ms` |               `38.9 ms` |            `-92.4%` |

- `bun run perf` では `page-tree` の描画・検索コストが落ちた結果、初期同期中の UI コミット時間（`-92.4%`）やメモ一覧・ページオープン時の Long Task 全解消にも波及効果が確認された（`timing` の `initialSync` 全体時間はローカル workerd/IDB の実行揺れを含む）。

## 回帰・安全性検証

- 単体・Browser Mode テスト（`page-search.node.test.ts`・`page-tree-model.node.test.ts`・`page-tree.test.ts`・`ui-navigation.test.ts`）で、大文字小文字無視部分一致・添付名/キャプション検索・階層・折りたたみ/展開・オフスクリーン選択時の自動展開＆スクロール・検索時先頭リセット＆空結果 `<output>` 通知・#157 並べ替え・`Alt+Arrow`・`readOnly` 制御・`window` `dragend` クリーンアップ・ローカル編集/同期/未取得本文到着/削除時の `PageSearchIndex` 更新・ロック/ワークスペース切替/アカウント切替時の即時クリアを検証済み。
