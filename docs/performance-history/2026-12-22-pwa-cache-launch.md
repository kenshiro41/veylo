# PWA キャッシュ戦略・プリキャッシュ分割・起動速度計測（#349 / #350）

## 計測条件

- 対象コミット: `665b41fc60e64c69f084df8826bcc6b66542fa37`（`origin/main`）
- 実行日: 2026-12-22
- 環境: Linux 6.18.58.1-microsoft-standard-WSL2、Bun 1.5.0、Playwright Chromium（ローカル HTTP サーバー、合成データのみ）
- 配信条件: `/assets/*` は `public, max-age=31536000, immutable`、`/` および `/sw.js` は `no-cache`
- 試行回数: 各条件 `N=7`（p50 / p95 を算出）
- 実行コマンド:
  - `bun run build && bun scripts/measure-web-assets.ts apps/web/dist/client`
  - `bun scripts/performance/pwa-launch.ts --trials=7`

## #349 プリキャッシュ分割（必須コア vs 任意絵文字ロケール）

`apps/web/pwa.ts` の `partitionPrecacheAssets` により、`emoji-data-*.js` の動的 import マップから参照され、かつ他チャンクから参照されない非 `ja`/`en` 絵文字ロケールチャンク（22 ファイル）を `OPTIONAL_ASSETS` へ分離した。起動・ロック解除・エディター・同期・日本語/英語絵文字検索・変更履歴・Notion インポートはすべて `ASSETS`（必須 precache）に保持する。

| 区分                                        | ファイル数 |    raw (B) |   gzip (B) | Brotli (B) |
| ------------------------------------------- | ---------: | ---------: | ---------: | ---------: |
| 変更前（JS/CSS、SW 本体除く）               |         65 |  5,874,689 |  1,865,142 |  1,596,020 |
| 変更後・必須 (`ASSETS` 内 JS/CSS)           |         43 |  2,918,067 |    906,198 |    754,979 |
| 変更後・任意 (`OPTIONAL_ASSETS` 絵文字言語) |         22 |  2,956,622 |    958,944 |    841,041 |
| 削減効果（precache 対象 JS/CSS 比）         |        -22 | **-50.3%** | **-48.6%** | **-52.7%** |

※ 静的シェル（`/` 4,106 B、`/icon.svg` 234 B、`/manifest.webmanifest` 335 B）を含めた変更後の Cache Storage 合計は **46 エントリ / 2,922,742 B**。任意チャンクも SHA-256 検証付きで取得・キャッシュし、`MAX_OPTIONAL_CACHE_ENTRIES = 8` を超えた場合は古い任意エントリのみを削除する（必須コア資産は削除しない）。

## #349 キャッシュ読み出し戦略の比較（N=7）

| 戦略               | install req / bytes / ms        | warm HTTP hit `domInteractive` p50/p95 | warm HTTP hit FCP p50/p95 | HTTP miss `domInteractive` p50/p95 | HTTP miss FCP p50/p95 | cold SW `domInteractive` p50/p95 | cold SW FCP p50/p95 | offline |
| ------------------ | ------------------------------- | -------------------------------------: | ------------------------: | ---------------------------------: | --------------------: | -------------------------------: | ------------------: | ------- |
| `no-sw`            | —                               |                         13.3 / 15.0 ms |                36 / 56 ms |                                  — |                     — |                                — |                   — | NG      |
| `cache-first`      | 50 req / 2,956,008 B / 882.5 ms |                         12.6 / 16.1 ms |                48 / 60 ms |                     13.4 / 14.1 ms |            60 / 68 ms |                   16.0 / 17.7 ms |          44 / 72 ms | OK      |
| `http-probe-first` | 50 req / 2,956,548 B / 885.0 ms |                         13.6 / 14.7 ms |                44 / 68 ms |                     12.4 / 14.4 ms |            60 / 64 ms |                   15.6 / 17.1 ms |          40 / 52 ms | OK      |

※ `cache-first` / `http-probe-first` の warm reload `netReqs = 1` は `register("/sw.js", { updateViaCache: "none" })` による更新確認リクエスト、`no-sw` の `netReqs = 3` は `no-cache` シェル資産の再検証。

### 選定判断

- **`cache-first`（+ `openActiveCache()` による `Cache` ハンドル再利用）を維持する。**
- `http-probe-first`（`fetch(req, { mode: 'same-origin', cache: 'only-if-cached', credentials, integrity })` → Cache Storage フォールバック）は warm HTTP hit の `domInteractive` p50（13.6 ms vs 12.6 ms）・FCP p95（68 ms vs 60 ms）で優位性がなく、二重 lookup とリクエストモード/整合性制御の複雑さが増えるため採用しない。
- Chrome の Service Worker Static Routing API（`event.addRoutes`）は WebKit/Safari・Firefox で未対応であり、複数タブ更新時の世代ピン留めと整合性検証を迂回するリスクがあるため採用しない。

## 未計測項目（実環境・実機）

- Cloudflare 実エッジの RTT・圧縮後転送量（Brotli 配信）
- WebKit、iOS Safari、Android Chrome 実機での Disk/Memory Cache 挙動およびオフライン起動時間
