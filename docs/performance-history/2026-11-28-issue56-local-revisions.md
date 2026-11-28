# Issue #56: ローカル編集履歴の全件復号と保存時の履歴件数取得の最適化

- 関連 Issue: [#56 [P3][Perf] ローカル編集履歴の全件復号と保存時の履歴件数取得を最適化する](https://github.com/kenshiro41/veylo/issues/56)
- 実行日: 2026-11-28
- 基準コミット（Before 計測）: `fea3c7b68024ac5f23c31da075cf1a73325257c1`（After 計測は最新 `origin/main` `aa14e64` 統合後のローカル作業ツリーで実施）
- 実行環境: Linux x64 / Bun `1.4.5` / Chromium `159.0.8154.6`（ブラウザ IndexedDB・WebCrypto 実測。Cloudflare 本番エッジ・リモート D1/R2 通信は本検証の対象外・未計測）

## 対応内容

1. **Dexie v3 履歴順序索引と世代付きカーソルページング（`packages/storage/src/index.ts`, `packages/storage/src/revisions.ts`, `packages/sync/src/index.ts`）**
   - `revisions` に複合順序キー `historyOrder: [itemId, version ?? baseVersion ?? 0, version === undefined ? 1 : 0, localOrder ?? 0, item.updatedAt, id]` の索引を追加。Dexie フックによる `put()` 前の余計な `get()` を避けるため、`withHistoryOrder()` と v2→v3 `.upgrade()` で明示的に維持。
   - `LocalStore.revisionsPage(itemId, { limit, cursor })` は `[revisions, meta]` の単一 `"r"` トランザクション内でページングし、`HistoryCursor = { key, epoch }` により ACK・`apply`・手動/自動競合解決で既存版の順序が変わった際に `history-epoch:<itemId>` を更新し、stale cursor を検知して先頭から一貫リセット（`reset: true`）する契約を追加。
   - **タイブレーク契約の設計判断**: `version ?? baseVersion`・未確定フラグ・`localOrder`・`updatedAt` がすべて一致する旧形式行は、単一降順 IDB カーソルの一貫性と単純さのため `id` 降順で決定的に並べる（旧実装は非ユニーク索引の主キー昇順＋安定ソートで `id` 昇順）。
2. **必要時復号と履歴ダイアログのページング（`apps/web/src/application/pages/vault-history.client.ts`, `apps/web/src/ui/panels.client.tsx`）**
   - `VaultHistory.history(itemId, { limit, cursor })` をページング応答 `{ items, nextCursor, hasMore, reset }`（既定 `30` 件）へ変更し、未表示ページの復号を回避。IDB 読取後・復号後の双方でロック世代を確認してロック中の非同期結果を破棄。
   - `HistoryDialog` に「さらに読み込む」ボタンを追加し、`requestSeqRef` によるリクエスト世代管理で StrictMode 再実行・ページ切替・アンマウント時の古い応答を破棄。`reset: true` 応答時は最新先頭ページへ置き換えて未表示履歴の欠落・重複を防止。
3. **`localOrder` 原子的採番と所有契約（`packages/storage/src/index.ts`, `packages/storage/src/revisions.ts`）**
   - `count()`・`[itemId, localOrder]` 末尾キー取得（`latestKey`）・`LocalItem.localOrder` カウンター（`itemCounter`）を実測比較し、`LocalStore.save()` が既に実行している `items.get` / `items.put` に統合できる `LocalItem.localOrder` を採用。
   - **所有契約**: v3 スキーマでは `LocalItem.localOrder` と `LocalRevision.historyOrder` を必須フィールドとし、v2→v3 `.upgrade()`（`upgradeRevisionsToV3`、`migrateLegacyStore` 経由の旧 DB オープン時も含む）・`LocalStore.apply()`・バックアップ復元・Notion インポートを含む全書き込み経路で初期化を保証する。これにより、`save()` 内の全件走査フォールバックを廃止し、常に `(previous?.localOrder ?? 0) + 1` の O(1) で採番する（なお、下の `firstSaveUninitialized` 行は必須化・フォールバック廃止前の参考計測値）。

## 計測条件・再現コマンド

```sh
bun --preload ./scripts/bun-compat.ts scripts/performance/local-revisions.ts
```

- 合成データ: 単一ページに対して `1,000` 版および `10,000` 版（確定版 `N - 5` 件 ＋ ローカル未確定版 `5` 件、各版 512 文字本文を AES-GCM 正規暗号化）。ページサイズ `30`。
- `upgradeV2ToV3`: v2 スキーマ DB を v3 `LocalStore` で初回オープンする一回限りの移行負荷。
- `firstSaveAfterUpgrade`: v2→v3 移行直後（ローカル履歴あり）の 1 回目の `save()`（ウォームアップ除外なし）。
- `firstSaveRemoteOnlyAfterUpgrade`: v2→v3 移行直後（リモート確定履歴のみ・`localOrder` なし）の 1 回目の `save()`。
- `firstSaveAfterRemoteApply`: v3 新規 DB でリモート確定履歴を `apply()` 受領した直後の 1 回目の `save()`。
- `firstSaveUninitialized`: `items.localOrder` が欠落した例外状態でのフォールバック初回 `save()`。
- `saveRevision`: 定常 `LocalStore.save()` 20 試行の分位・平均。
- `localOrderCandidates`: 同一規模 DB で 3 方式をウォームアップ 1 回 ＋ 40 試行。

## 実測結果（Before / After 比較）

### 1,000 版

| 操作 / 指標                                       |          Before (`fea3c7b`) |                   After (Issue #56) | 変化 / 評価                         |
| ------------------------------------------------- | --------------------------: | ----------------------------------: | ----------------------------------- |
| `initialHistory` 経過時間                         |                  `297.3 ms` |                           `11.3 ms` | `-96.2%`（約 26x 高速化）           |
| `initialHistory` 返却件数 / IDB 読取行            |           `1,000` / `1,000` |                         `30` / `31` | `-96.9%` 行（epoch 参照含め Req 2） |
| `initialHistory` decrypt 回数                     |                     `2,000` |                                `60` | `-97.0%`                            |
| `initialHistory` JS Heap                          | `12.46 MB` (`12,461,668 B`) |           `3.82 MB` (`3,817,060 B`) | 改善（30 件のみ復号）               |
| `loadMoreHistory` 経過時間 / 読取行 / decrypt     |             N/A（全件一括） |              `9.7 ms` / `31` / `60` | O(pageSize)                         |
| `saveRevision` p50 / p95 / avg                    |   `1.7` / `2.5` / `1.86 ms` |           `1.6` / `2.6` / `1.80 ms` | 同等〜改善（Req `6→5`）             |
| `saveRevision` IDB Tx / Req / ReadRows            |             `1` / `6` / `1` |                     `1` / `5` / `1` | `count()` 除去で Req `-1`           |
| `upgradeV2ToV3`（一回限り）                       |                         N/A | `161.4 ms` / `1,001` 行 / `3.09 MB` | 初回起動移行コスト                  |
| `firstSaveAfterUpgrade`（ローカル履歴あり）       |                         N/A |         `4.2 ms` / Req `4` / `1` 行 | 事前初期化により全件走査なし        |
| `firstSaveRemoteOnlyAfterUpgrade`（リモート専用） |                         N/A |         `3.4 ms` / Req `4` / `1` 行 | リモート専用ページも全件走査なし    |
| `firstSaveAfterRemoteApply`（v3 新規 apply 後）   |                         N/A |         `3.2 ms` / Req `4` / `1` 行 | `apply()` 初期化により全件走査なし  |
| `firstSaveUninitialized`（例外的フォールバック）  |                         N/A |    `51.5 ms` / Req `5` / `1,001` 行 | 例外経路のみ 1 回走査、以後 O(1)    |

### 10,000 版

| 操作 / 指標                                       |          Before (`fea3c7b`) |                      After (Issue #56) | 変化 / 評価                                |
| ------------------------------------------------- | --------------------------: | -------------------------------------: | ------------------------------------------ |
| `initialHistory` 経過時間                         |                `3,560.6 ms` |                              `14.8 ms` | `-99.6%`（約 241x 高速化）                 |
| `initialHistory` 返却件数 / IDB 読取行            |         `10,000` / `10,000` |                            `30` / `31` | `-99.69%` 行（epoch 参照含め Req 2）       |
| `initialHistory` decrypt 回数                     |                    `20,000` |                                   `60` | `-99.70%`                                  |
| `initialHistory` JS Heap                          | `28.55 MB` (`28,545,468 B`) |            `12.24 MB` (`12,244,076 B`) | 大幅削減（10,000 件全復号を解消）          |
| `loadMoreHistory` 経過時間 / 読取行 / decrypt     |             N/A（全件一括） |                `13.5 ms` / `31` / `60` | O(pageSize)                                |
| `saveRevision` p50 / p95 / avg                    |  `5.1` / `10.8` / `6.09 ms` |              `1.7` / `3.8` / `2.02 ms` | `-66.7%` p50 / `-64.8%` p95 / `-66.8%` avg |
| `saveRevision` IDB Tx / Req / ReadRows            |             `1` / `6` / `1` |                        `1` / `5` / `1` | `count()` 除去で O(N)→O(1)・Req `-1`       |
| `upgradeV2ToV3`（一回限り）                       |                         N/A | `1,540.5 ms` / `10,001` 行 / `9.40 MB` | 初回起動移行コスト                         |
| `firstSaveAfterUpgrade`（ローカル履歴あり）       |                         N/A |            `4.3 ms` / Req `4` / `1` 行 | 事前初期化により全件走査なし               |
| `firstSaveRemoteOnlyAfterUpgrade`（リモート専用） |                         N/A |            `2.6 ms` / Req `4` / `1` 行 | リモート専用ページも全件走査なし           |
| `firstSaveAfterRemoteApply`（v3 新規 apply 後）   |                         N/A |            `5.3 ms` / Req `4` / `1` 行 | `apply()` 初期化により全件走査なし         |
| `firstSaveUninitialized`（例外的フォールバック）  |                         N/A |     `462.3 ms` / Req `5` / `10,001` 行 | 例外経路のみ 1 回走査、以後 O(1)           |

### `localOrder` 採番候補の単体比較（40 試行）

|   履歴数 | `count` (p50 / p95 / avg) | `latestKey` (p50 / p95 / avg) | `itemCounter` (p50 / p95 / avg) |
| -------: | ------------------------: | ----------------------------: | ------------------------------: |
|  `1,000` |     `0.1 / 0.2 / 0.13 ms` |         `0.1 / 0.2 / 0.15 ms` |           `0.1 / 0.2 / 0.11 ms` |
| `10,000` |     `0.3 / 0.4 / 0.37 ms` |         `0.1 / 0.2 / 0.14 ms` |           `0.1 / 0.2 / 0.11 ms` |

- `itemCounter`（`LocalItem.localOrder`）は `save()` が既に実行する `items.get(item.id)` を再利用し、IDB リクエストを `6 → 5` へ削減しつつ 10,000 版時の定常保存時間を約 65〜67% 短縮できたため採用。リモート専用ページの v2 移行および v3 新規 `apply()` でも `localOrder: 0` を初期化するため、初回保存はいずれも 1 行読取（`2.6–5.3 ms`）の O(1) で完了する。
