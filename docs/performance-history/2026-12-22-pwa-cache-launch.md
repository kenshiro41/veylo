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

## #350 SW 有効時の起動・復帰速度と Navigation Preload 評価（N=7）

実行コマンド: `bun scripts/performance/pwa-launch.ts --mode=launch --trials=7`（仮想 WebAuthn Passkey を用い、人間の操作待ち時間を除外して測定。`throttled-4x-cpu` は CDP で RTT `150 ms` / 下り `1.6 Mbps` / CPU `4x`、`standalone-resume` は `display-mode: standalone` をエミュレーション）。

| 戦略                        | シナリオ            | `workerStart` p50/p95 | `responseStart` p50/p95 | `domInteractive` p50/p95 | FCP p50/p95 | LCP p50/p95 | ロック画面表示 p50/p95 | 解除→編集可能 p50/p95 | Long Tasks (p95 max) | Heap (MiB) | req (p50) | 転送量 (B, p50) |
| --------------------------- | ------------------- | --------------------: | ----------------------: | -----------------------: | ----------: | ----------: | ---------------------: | --------------------: | -------------------: | ---------: | --------: | --------------: |
| `no-sw`                     | `first-visit` (N=1) |                 0 / 0 |               5.9 / 5.9 |              29.1 / 29.1 |   132 / 132 |   452 / 452 |          904.1 / 904.1 |                     — |             0 (0 ms) |      10.11 |        36 |       2,327,408 |
| `no-sw`                     | `warm-launch`       |                 0 / 0 |               4.0 / 5.2 |              13.4 / 14.5 |     40 / 56 |   344 / 356 |          834.3 / 841.3 |         820.9 / 834.1 |             0 (0 ms) |      10.11 |         2 |           4,340 |
| `no-sw`                     | `throttled-4x-cpu`  |                 0 / 0 |           156.8 / 160.0 |            205.0 / 212.9 |   316 / 324 |   660 / 696 |      1,098.5 / 1,108.6 |                     — |             0 (0 ms) |      10.11 |         2 |           4,340 |
| `cache-first`               | `first-visit` (N=1) |                 0 / 0 |               2.7 / 2.7 |              16.9 / 16.9 |   100 / 100 |   432 / 432 |          880.4 / 880.4 |                     — |             0 (0 ms) |      10.11 |        50 |       2,956,568 |
| `cache-first`               | `warm-launch`       |             2.0 / 3.6 |               3.2 / 4.7 |              13.5 / 13.9 |     52 / 64 |   356 / 364 |          829.1 / 843.0 |         823.9 / 827.4 |             0 (0 ms) |      10.11 |         1 |          25,380 |
| `cache-first`               | `cold-sw-launch`    |             1.9 / 2.2 |               7.1 / 8.2 |              17.0 / 19.8 |     48 / 60 |   356 / 364 |          836.2 / 848.3 |                     — |             0 (0 ms) |      10.11 |         1 |           4,106 |
| `cache-first`               | `offline-reload`    |             1.7 / 1.8 |               2.7 / 3.0 |              11.4 / 13.2 |     36 / 52 |   348 / 352 |          830.5 / 836.1 |                     — |             0 (0 ms) |      10.11 |         0 |               0 |
| `cache-first`               | `standalone-resume` |             1.8 / 2.5 |               2.9 / 3.8 |              12.8 / 23.9 |     48 / 64 |   356 / 364 |          828.6 / 844.9 |         821.5 / 833.1 |             0 (0 ms) |      10.11 |         1 |          25,380 |
| `cache-first`               | `throttled-4x-cpu`  |             5.1 / 6.3 |               6.1 / 7.6 |              47.7 / 53.7 |   164 / 200 |   504 / 528 |          945.2 / 977.9 |                     — |             0 (0 ms) |      10.11 |         0 |               0 |
| `cache-first`               | `post-update` (N=1) |                     — |                       — |                        — |           — |           — |                  30.6* |                     — |             0 (0 ms) |      10.11 |         0 |               0 |
| `network-first-nav-preload` | `first-visit` (N=1) |                 0 / 0 |               2.6 / 2.6 |              18.2 / 18.2 |   100 / 100 |   416 / 416 |          876.7 / 876.7 |                     — |             0 (0 ms) |      10.11 |        50 |       2,956,472 |
| `network-first-nav-preload` | `warm-launch`       |             2.6 / 3.6 |               4.9 / 5.9 |              14.6 / 15.3 |     48 / 68 |   356 / 364 |          831.9 / 847.7 |         818.4 / 821.3 |             0 (0 ms) |      10.11 |         2 |          29,390 |
| `network-first-nav-preload` | `cold-sw-launch`    |             1.8 / 2.0 |               7.0 / 7.4 |              16.5 / 17.6 |     52 / 56 |   352 / 364 |          830.8 / 835.5 |                     — |             0 (0 ms) |      10.11 |         1 |           4,106 |
| `network-first-nav-preload` | `offline-reload`    |             1.7 / 2.1 |               3.5 / 4.4 |              12.9 / 15.1 |     40 / 48 |   348 / 360 |          826.9 / 831.4 |                     — |             0 (0 ms) |      10.11 |         0 |               0 |
| `network-first-nav-preload` | `standalone-resume` |             2.8 / 3.8 |               4.9 / 6.2 |              14.4 / 15.2 |     44 / 48 |   340 / 356 |          829.3 / 830.3 |         819.4 / 826.1 |             0 (0 ms) |      10.11 |         2 |          29,390 |
| `network-first-nav-preload` | `throttled-4x-cpu`  |              5.3 / 18 |           162.6 / 175.0 |            205.7 / 223.1 |   320 / 340 |   660 / 700 |      1,103.8 / 1,125.1 |                     — |             0 (0 ms) |      10.11 |         2 |          29,390 |

※ `*` `post-update` は更新ボタン押下からロック画面再表示完了までの遷移計測値（直前ページの NavigationTiming は未転記）。

### 選定判断（Navigation Preload）

- **`cache-first` ナビゲーションを維持し、`network-first` + `navigationPreload.enable()` は採用しない。**
  - 低速回線・CPU 4x 条件で `cache-first` は `responseStart` **6.1 ms vs 162.6 ms**、`domInteractive` **47.7 ms vs 205.7 ms**、FCP **164 ms vs 320 ms**、LCP **504 ms vs 660 ms** と大幅に高速で、通常 `warm-launch` でも `/` の不要なネットワーク取得（`netReqs = 1` vs `2`）を発生させない。
- 一方、旧 SW 等が有効化したまま残る不要なプリロード通信を防ぐため、本番 SW の `activate` で `registration.navigationPreload.disable()` を feature detect 付きで呼び出し、万一キャッシュ未コミット時のフォールバック経路へ `event.preloadResponse` が渡った場合は再利用して二重 fetch を防ぐ安全策を実装した。

## 未計測項目（実環境・実機）

- Cloudflare 実エッジの RTT・圧縮後転送量（Brotli 配信）
- WebKit、iOS Safari、Android Chrome 実機での Disk/Memory Cache 挙動、standalone 復帰、およびオフライン起動時間
