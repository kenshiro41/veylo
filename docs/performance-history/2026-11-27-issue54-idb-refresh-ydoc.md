# Issue #54: IndexedDB 全件 refresh と Y.Doc 全件保持の解消

- 関連 Issue: [#54 [P2][Perf] IndexedDBの全件refreshとY.Docの全件保持を解消する](https://github.com/kenshiro41/veylo/issues/54)
- 実行日: 2026-11-27
- 基準コミット（Before 計測）: `bf8fb02e0c081b1ca5c553d6bc8a73b2a60de99d`（After 計測は同コミット上に Issue #54 変更を適用したローカル作業ツリーで実施）
- 実行環境: Linux x64 / Bun `1.4.5` / Chromium `159.0.8154.6`（ブラウザ IndexedDB・WebCrypto・Yjs 実測。Cloudflare 本番エッジ・リモート D1/R2 通信は本検証の対象外・未計測）

## 対応内容

1. **保管庫単位の Dexie v2 インデックスと部分取得（`packages/storage/src/index.ts`, `packages/sync/src/index.ts`）**
   - `items`（`id, item.vaultId`）、`queue`（`id, item.id, item.vaultId`）、`conflicts`（`id, local.vaultId`）の v2 インデックスを追加し、`itemsByVault` / `itemsByIds` / `itemVaultIds` / `queueByVault` / `conflictsByVault` / `conflictCountByVault` で非選択保管庫・未変更ページの全件走査を解消。
   - `synchronize()` が更新・競合対象のページ ID 集合（`changedIds`）を返すようにし、単一ページ同期・競合解決後は `refresh({ ids })` のみを実行。
2. **平文投影キャッシュと差分 `refresh({ ids })`（`apps/web/src/application/vault-state.client.ts`, `page-refresh.client.ts`, `vault-reading.client.ts`, `page-documents.client.ts`）**
   - 解除中メモリ（`clearPages()` で必ず破棄）に `loadedPages` / `loadedNavigation` / `displayedItems` を保持し、非選択ページの本文検索・階層構築を `Y.Doc` なしで実行可能に維持。
   - 増分更新時は `itemsByIds` / `meta.bulkGet` のみを読み、`navigation:*` の暗号文フィンガープリントと版数一致時は復号・一覧再構築をスキップ。
3. **オンデマンド・上限付き `Y.Doc` プール（`page-documents.client.ts`, `vault-core.client.ts`, `ui/editor/document.client.tsx`）**
   - `Y.Doc` は選択ページ・編集/移動/競合マージ対象を開いたときに `ensurePageDocument()` で遅延ロードし、アイドル保持上限を `MAX_IDLE_PAGE_DOCUMENTS = 8` に制限（選択中・未保存 `dirtyPages`・未解決競合 `conflicts` はピン留め、超過時は LRU 順に `doc.destroy()`）。

## 計測条件・再現コマンド

```sh
bun --preload ./scripts/bun-compat.ts scripts/performance/local-refresh.ts
```

- 合成データ: 2 保管庫構成（個人保管庫 `1,000` / `10,000` ページ ＋ 共有保管庫 `500` ページ）。`selectiveNavSingleUpdate` では先行ナビゲーション `meta` 1,000 / 10,000 件の状態で単一ページのナビゲーション更新（`navigation:*` 1 件）を計測。
- スコープ外・未計測:
  - サイドバーや一覧 DOM の仮想スクロール・ページツリー描画自体の最適化（Issue #54 で明示的に別課題として分離）。
  - 履歴表示 UI 側の最適化およびリモート Cloudflare Workers 上の実環境計測。
  - ローカル E2E スイート `bun run perf`（`scripts/performance/run.ts`）は未更新（ブラウザ内部の `refresh` / `Y.Doc` / IDB / decrypt 内訳は `local-refresh.ts` で直接計測）。

## 実測結果（Before / After 比較）

### 1,000 個人ページ ＋ 500 共有ページ

| 操作                       | 指標                         |                          Before (`bf8fb02`) |                 After (Issue #54) |                             変化 |
| -------------------------- | ---------------------------- | ------------------------------------------: | --------------------------------: | -------------------------------: |
| `unlockFullRefresh`        | 経過時間                     |                                  `764.3 ms` |                        `425.3 ms` |                         `-44.4%` |
|                            | IDB 読取行 / Tx              |              `1,502` (`items: 1,500`) / `8` |   `1,005` (`items: 1,003`) / `10` |            共有保管庫 500 件除外 |
|                            | decrypt 回数                 |                                     `2,003` |                           `2,005` | 選択 1 件の `Y.Doc` 生成分のみ増 |
|                            | Live `Y.Doc` (Peak)          |                           `1,000` (`1,000`) |                         `1` (`1`) |                         `-99.9%` |
|                            | JS Heap                      |                 `22.37 MB` (`22,365,244 B`) |       `16.08 MB` (`16,080,204 B`) |                         `-28.1%` |
| `switchToSmallVault`       | 経過時間                     |                                  `401.1 ms` |                        `199.8 ms` |                         `-50.2%` |
|                            | IDB 読取行 / Tx              |              `1,501` (`items: 1,500`) / `6` |        `504` (`items: 503`) / `8` |                      `-66.4%` 行 |
|                            | decrypt 回数                 |                                     `1,002` |                           `1,004` | 選択 1 件の `Y.Doc` 生成分のみ増 |
|                            | Live `Y.Doc` (Peak)          |                             `500` (`1,000`) |                         `1` (`1`) |         `-99.8%` (`-99.9%` Peak) |
|                            | JS Heap                      |                 `18.85 MB` (`18,846,480 B`) |       `15.59 MB` (`15,587,716 B`) |                         `-17.3%` |
| `singlePageSyncRefresh`    | 経過時間                     |                                   `83.4 ms` |                         `28.7 ms` |                         `-65.6%` |
|                            | IDB 読取行 / Tx              |             `1,509` (`items: 1,501`) / `24` | `11` (`items: 3, meta: 8`) / `25` |                      `-99.3%` 行 |
|                            | decrypt 回数                 |                                         `7` |                               `9` |               非対象ページ復号 0 |
|                            | Live `Y.Doc`                 |                                     `1,000` |                               `1` |                         `-99.9%` |
| `openSequentialPages`      | 経過時間 / 読取行            |                              `0.2 ms` / `0` |  `36.1 ms` / `20` (`40` decrypts) |           オンデマンド復号に切替 |
|                            | Live / Peak / 未破棄 `Y.Doc` |                 `1,000` / `1,000` / `1,000` |                  `9` / `10` / `9` |      LRU 退避（選択 1 + 待機 8） |
|                            | JS Heap                      |                 `22.12 MB` (`22,123,644 B`) |       `16.13 MB` (`16,131,408 B`) |                         `-27.1%` |
| `selectiveNavSingleUpdate` | 経過時間                     |                                  `142.1 ms` |                          `2.8 ms` |        `-98.0%`（約 51x 高速化） |
|                            | IDB 読取行 / Tx              | `2,501` (`items: 1,500, meta: 1,001`) / `5` |   `2` (`items: 1, meta: 1`) / `5` |                      `-99.9%` 行 |
|                            | decrypt 回数                 |                                     `1,001` |                               `1` |                         `-99.9%` |
|                            | Live `Y.Doc`                 |                                     `1,000` |                               `9` |                         `-99.1%` |

### 10,000 個人ページ ＋ 500 共有ページ

| 操作                       | 指標                         |                             Before (`bf8fb02`) |                 After (Issue #54) |                             変化 |
| -------------------------- | ---------------------------- | ---------------------------------------------: | --------------------------------: | -------------------------------: |
| `unlockFullRefresh`        | 経過時間                     |                                   `7,288.6 ms` |                      `3,839.7 ms` |                         `-47.3%` |
|                            | IDB 読取行 / Tx              |               `10,502` (`items: 10,500`) / `8` | `10,005` (`items: 10,003`) / `10` |            共有保管庫 500 件除外 |
|                            | decrypt 回数                 |                                       `20,003` |                          `20,005` | 選択 1 件の `Y.Doc` 生成分のみ増 |
|                            | Live / 未破棄 `Y.Doc`        |                            `10,000` / `10,000` |                         `1` / `1` |                        `-99.99%` |
|                            | JS Heap                      |                    `93.35 MB` (`93,349,376 B`) |       `32.05 MB` (`32,049,648 B`) |                         `-65.7%` |
| `switchToSmallVault`       | 経過時間                     |                                     `755.7 ms` |                        `194.9 ms` |                         `-74.2%` |
|                            | IDB 読取行 / Tx              |               `10,501` (`items: 10,500`) / `6` |        `504` (`items: 503`) / `8` |                      `-95.2%` 行 |
|                            | decrypt 回数                 |                                        `1,002` |                           `1,004` | 選択 1 件の `Y.Doc` 生成分のみ増 |
|                            | Live `Y.Doc` (Peak)          |                               `500` (`10,000`) |                         `1` (`1`) |        `-99.8%` (`-99.99%` Peak) |
|                            | JS Heap                      |                    `30.50 MB` (`30,495,920 B`) |       `26.91 MB` (`26,912,512 B`) |                         `-11.8%` |
| `singlePageSyncRefresh`    | 経過時間                     |                                     `456.5 ms` |                         `19.9 ms` |        `-95.6%`（約 23x 高速化） |
|                            | IDB 読取行 / Tx              |              `10,509` (`items: 10,501`) / `24` | `11` (`items: 3, meta: 8`) / `25` |                     `-99.90%` 行 |
|                            | decrypt 回数                 |                                            `7` |                               `9` |               非対象ページ復号 0 |
|                            | Live `Y.Doc`                 |                                       `10,000` |                               `1` |                        `-99.99%` |
|                            | JS Heap                      |                    `92.96 MB` (`92,963,592 B`) |       `31.78 MB` (`31,778,232 B`) |                         `-65.8%` |
| `openSequentialPages`      | 経過時間 / 読取行            |                                 `0.4 ms` / `0` |  `31.5 ms` / `20` (`40` decrypts) |           オンデマンド復号に切替 |
|                            | Live / Peak / 未破棄 `Y.Doc` |                 `10,000` / `10,000` / `10,000` |                  `9` / `10` / `9` |     `-99.91%`（選択 1 + 待機 8） |
|                            | JS Heap                      |                    `92.73 MB` (`92,725,680 B`) |       `31.86 MB` (`31,858,792 B`) |                         `-65.6%` |
| `selectiveNavSingleUpdate` | 経過時間                     |                                   `1,277.5 ms` |                          `4.4 ms` |       `-99.7%`（約 290x 高速化） |
|                            | IDB 読取行 / Tx              | `20,501` (`items: 10,500, meta: 10,001`) / `5` |   `2` (`items: 1, meta: 1`) / `5` |                     `-99.99%` 行 |
|                            | decrypt 回数                 |                                       `10,001` |                               `1` |                        `-99.99%` |
|                            | Live `Y.Doc`                 |                                       `10,000` |                               `9` |                        `-99.91%` |
|                            | JS Heap                      |                    `99.68 MB` (`99,677,508 B`) |       `43.17 MB` (`43,167,892 B`) |                         `-56.7%` |
