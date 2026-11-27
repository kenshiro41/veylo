# Issue #56: ローカル編集履歴の全件復号と保存時の履歴件数取得の最適化

- 関連 Issue: [#56 [P3][Perf] ローカル編集履歴の全件復号と保存時の履歴件数取得を最適化する](https://github.com/kenshiro41/veylo/issues/56)
- 実行日: 2026-11-28
- 基準コミット（Before 計測）: `fea3c7b68024ac5f23c31da075cf1a73325257c1`（After 計測は同コミット上に Issue #56 変更を適用したローカル作業ツリーで実施）
- 実行環境: Linux x64 / Bun `1.4.5` / Chromium `159.0.8154.6`（ブラウザ IndexedDB・WebCrypto 実測。Cloudflare 本番エッジ・リモート D1/R2 通信は本検証の対象外・未計測）

## 対応内容

1. **Dexie v3 履歴順序索引とカーソルページング（`packages/storage/src/index.ts`）**
   - `revisions` に複合順序キー `historyOrder: [itemId, version ?? baseVersion ?? 0, version === undefined ? 1 : 0, localOrder ?? 0, item.updatedAt, id]` の索引を追加（v2 からの `.upgrade()` 移行および `creating` / `updating` フックで全書き込み経路の一貫性を維持）。
   - `LocalStore.revisionsPage(itemId, { limit, cursor })` を追加し、現行の並び順契約（確定版・ローカル未確定版・旧形式タイムスタンプフォールバック）を保ったまま `limit + 1` 行のみを降順取得。
2. **必要時復号と履歴ダイアログのページング（`apps/web/src/application/pages/vault-history.client.ts`, `apps/web/src/ui/panels.client.tsx`）**
   - `VaultHistory.history(itemId, { limit, cursor })` をページング応答 `{ items, nextCursor, hasMore }` へ変更し、既定 `30` 件単位でのみ復号。IDB 読取後・復号後の双方でロック世代を検証し、ロック中の非同期結果を破棄。
   - `HistoryDialog` に「さらに読み込む」ボタンを追加し、追加取得中もアンマウント・ページ切替時に結果を破棄。
3. **`localOrder` 原子的採番の比較と採用（`packages/storage/src/index.ts`）**
   - `count()`・`[itemId, localOrder]` 末尾キー取得（`latestKey`）・`LocalItem.localOrder` カウンター（`itemCounter`）を実測比較。
   - `LocalStore.save()` が既に同一トランザクション内で `items.get(item.id)` / `items.put(...)` を実行しているため、追加索引も追加クエリも不要な `LocalItem.localOrder` カウンターを採用（未初期化行のみ既存 `revisions` 最大値 + 1 へフォールバック）。`apply()` および競合解決でも `localOrder` を引き継ぎ単調性を維持。

## 計測条件・再現コマンド

```sh
bun --preload ./scripts/bun-compat.ts scripts/performance/local-revisions.ts
```

- 合成データ: 単一ページに対して `1,000` 版および `10,000` 版（確定版 `N - 5` 件 ＋ ローカル未確定版 `5` 件、各版 512 文字本文を AES-GCM 正規暗号化）。ページサイズ `30`。
- `saveRevision`: 既存 `1,000` / `10,000` 版の状態で `LocalStore.save()` をウォームアップ 1 回 ＋ 20 回連続実行。
- `localOrderCandidates`: 同一規模 DB で 3 方式をウォームアップ 1 回 ＋ 40 回実行。
- スコープ外・未計測: 履歴の削除・保持期限変更（Issue #56 で明示的にスコープ外）、リモート Cloudflare 環境計測。

## 実測結果（Before / After 比較）

### 1,000 版

| 操作 / 指標                                   |          Before (`fea3c7b`) |           After (Issue #56) |                             変化 |
| --------------------------------------------- | --------------------------: | --------------------------: | -------------------------------: |
| `initialHistory` 経過時間                     |                  `297.3 ms` |                   `15.1 ms` |               `-94.9%`（約 20x） |
| `initialHistory` 返却件数 / IDB 読取行        |           `1,000` / `1,000` |                 `30` / `31` |                      `-96.9%` 行 |
| `initialHistory` decrypt 回数                 |                     `2,000` |                        `60` |                         `-97.0%` |
| `initialHistory` JS Heap                      | `12.46 MB` (`12,461,668 B`) | `11.51 MB` (`11,511,772 B`) |                          `-7.6%` |
| `loadMoreHistory` 経過時間 / 読取行 / decrypt |             N/A（全件一括） |     `11.8 ms` / `31` / `60` |                      O(pageSize) |
| `loadMoreHistory` JS Heap                     |                         N/A | `11.58 MB` (`11,583,456 B`) |                      O(pageSize) |
| `saveRevision` p50 / p95 / avg                |   `1.7` / `2.5` / `1.86 ms` |   `2.1` / `2.6` / `2.12 ms` | フック存在確認 `get` 分 +0.26 ms |
| `saveRevision` IDB Tx / Req / ReadRows        |             `1` / `6` / `1` |             `1` / `6` / `1` |                         変わらず |

### 10,000 版

| 操作 / 指標                                   |          Before (`fea3c7b`) |           After (Issue #56) |                        変化 |
| --------------------------------------------- | --------------------------: | --------------------------: | --------------------------: |
| `initialHistory` 経過時間                     |                `3,560.6 ms` |                   `11.6 ms` |         `-99.7%`（約 307x） |
| `initialHistory` 返却件数 / IDB 読取行        |         `10,000` / `10,000` |                 `30` / `31` |                `-99.69%` 行 |
| `initialHistory` decrypt 回数                 |                    `20,000` |                        `60` |                   `-99.70%` |
| `initialHistory` JS Heap                      | `28.55 MB` (`28,545,468 B`) | `18.55 MB` (`18,548,840 B`) |                    `-35.0%` |
| `loadMoreHistory` 経過時間 / 読取行 / decrypt |             N/A（全件一括） |     `13.2 ms` / `31` / `60` |                 O(pageSize) |
| `loadMoreHistory` JS Heap                     |                         N/A | `18.59 MB` (`18,585,028 B`) |                 O(pageSize) |
| `saveRevision` p50 / p95 / avg                |  `5.1` / `10.8` / `6.09 ms` |   `2.2` / `4.3` / `2.56 ms` | `-56.9%` p50 / `-60.2%` p95 |
| `saveRevision` IDB Tx / Req / ReadRows        |             `1` / `6` / `1` |             `1` / `6` / `1` |  `count()` 除去で O(N)→O(1) |

### `localOrder` 採番候補の単体比較（40 試行）

|   履歴数 | `count` (p50 / p95 / avg) | `latestKey` (p50 / p95 / avg) | `itemCounter` (p50 / p95 / avg) |
| -------: | ------------------------: | ----------------------------: | ------------------------------: |
|  `1,000` |     `0.1 / 0.2 / 0.12 ms` |         `0.1 / 0.2 / 0.15 ms` |           `0.1 / 0.2 / 0.11 ms` |
| `10,000` |     `0.4 / 0.6 / 0.46 ms` |         `0.2 / 0.3 / 0.23 ms` |           `0.2 / 0.3 / 0.19 ms` |

- `itemCounter` は `save()` が既に実行する `items.get(item.id)` を再利用するため、`revisions` への追加索引や `count()` 走査なしで 10,000 版時の保存時間を約 57〜60% 短縮できたため採用。
