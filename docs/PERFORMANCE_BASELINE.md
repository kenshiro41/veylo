# PERF-01 パフォーマンス計測

ルートで `bun install --frozen-lockfile` と `bun --bun node_modules/@playwright/test/cli.js install chromium` を実行します。計測は Chromium、ビルド済み UI、ローカル workerd、D1、Durable Objects、WebSocket、IndexedDB を使います。ポート 4318 を使用し、試行ごとに新しいブラウザーコンテキストとローカル DB を作成します。ベンチマーク同士や他の負荷試験は順に実行してください。

```sh
PERF_MODE=timing bun run perf > /tmp/veylo-timing.json
PERF_MODE=profile bun run perf > /tmp/veylo-profile.json
```

両モードで React のプロファイリング用ビルドを使います。`timing` では計測用のブラウザーフック、D1 観測、Tail を無効にします。`profile` との差は計測負荷の目安です。変更前後で同じモード、端末、Bun・Chromium のバージョン、データ量、回線条件を使い、JSON と対象コミットを保存します。通常の本番バンドルの JS サイズを計る場合は、`bun run build` の後に `PERF_MODE=profile bun --preload ./scripts/bun-compat.ts scripts/performance/run.ts` を実行します。

| 環境変数          | 値                                                                  |   既定 |
| ----------------- | ------------------------------------------------------------------- | -----: |
| `PERF_ITEMS`      | 10 / 1,000 / 10,000 件                                              |  1,000 |
| `PERF_HISTORY`    | 対象メモの初期履歴 1 / 100 / 1,000 版                               |      1 |
| `PERF_DEVICES`    | 1 / 3 / 10 端末                                                     |      3 |
| `PERF_LATENCY_MS` | Chromium の HTTP 遅延。100 以上で高遅延試験                         |      0 |
| `PERF_IDLE_MS`    | 無操作の観測時間。既定値は 25 秒の WS ping と 30 秒の同期を含む長さ | 31,000 |
| `PERF_SAMPLES`    | 同じ条件の独立試行数                                                |      3 |

```sh
PERF_ITEMS=10 PERF_DEVICES=1 PERF_SAMPLES=1 PERF_IDLE_MS=1000 bun run perf
PERF_ITEMS=10000 PERF_HISTORY=1000 PERF_DEVICES=10 PERF_LATENCY_MS=100 PERF_MODE=profile bun run perf
```

初回起動は新規保管庫の画面が表示されるまで、アンロックは一覧領域が現れるまで測ります。初回同期は承認済みの端末で鍵情報だけをセットした状態から開始します。同期イベント数はメモ件数と対象メモの追加履歴の合計です。差分同期では別のメモに 100 版を追加します。両方で取得イベント数を照合します。

同期後に一覧の検索と再表示、1 メモの切り替えとエディター表示、タイトル保存、連続入力を行います。アイドル観測と配信テストでは、同じページに最大 10 端末相当の WebSocket を接続します。再接続は DO からソケットを切断し、ブラウザーの再接続後の同期までを測ります。オフライン復帰は Chromium の実際の一時切断中に編集してから再同期します。協調編集では独立した 2 つのブラウザーコンテキストで編集し、両方の更新が双方の画面に現れることを確認します。1 端末の設定では協調編集を省略します。

## JSON の読み方

- `latencyMs` は操作完了までの時間で、`httpLatencyMs` は Chromium が観測した API 応答完了までの時間です。p50 / p95 / p99 は nearest rank で計算します。試行数 3 の p95 と p99 は最大値です。`httpRequests`、失敗数、失敗率は操作ごとに集計し、初回起動で認証前の `/api/me` が返す 401 も含みます。同期のページ件数は `eventsPerPage` に記録します。
- `runtime` はローカルの Worker・DO 呼出、D1 ステートメント数・バインディング呼出数・行数、DO fetch、レート制限照会、R2 操作、WS 接続・受信・ACK 等の送信・ブロードキャスト配信を集計します。`wsSent` と `wsDelivery` の和が送信数です。ブラウザーからの WS アップグレードは HTTP 応答集計と別に数えます。
- `d1ByQuery` はパラメーター化された SQL 形状のハッシュごとに集計します。`bindingMs` は D1 バインディング往復、`sqlMs` は D1 の実行メタデータです。Drizzle の SELECT が使用する `raw()` と `first()` については、取得結果をそのまま返し、同じ SELECT の追加実行で D1 メタデータを取得します。各 SELECT の `EXPLAIN QUERY PLAN` から操作とインデックス名を記録します。追加 SQL はアプリのクエリ数・行数集計から除きます。
- `client` はネイティブ IndexedDB トランザクション、Web Crypto の暗号化・復号、Long Task、React の Commit を集計します。Argon2id を含む解除全体は `unlock` で測ります。`javascriptBytes` は同一オリジンから取得した JS の encoded body size、`yjsSnapshotBytes` は保存した暗号文を測定側で検証・復号した後に数えた Yjs 更新のバイト数です。
- ローカルの Tail が CPU・wall time の値を返さない場合は `null` を出力します。Cloudflare 上の CPU、サブリクエスト、DO のアイドル稼働時間、課金利用量は下記の手順で確認します。

DB の初期化とデバイス承認済み状態の準備は計測区間の外です。サーバーは合成データだけを使用します。JSON は固定の操作名・集計、SQL 形状のハッシュ、プランの種類とインデックス名を出力します。メモ本文、暗号文、鍵、資格情報、URL、SQL パラメーター、Cloudflare のログ原文は保存しません。

## ローカル基準値

2026-11-18、Linux x64（Ryzen 9 3900X）、Bun 1.4.4、Chromium 159.0.8154.6。1,000 件、履歴 1 版、3 端末、追加 HTTP 遅延なし、各モード 3 試行。

| 操作              | timing p50 / p95（ms） | profile p50 / p95（ms） | D1 rows read（3 試行合計） |
| ----------------- | ---------------------: | ----------------------: | -------------------------: |
| 初回起動          |              939 / 967 |               937 / 943 |                          0 |
| アンロック        |              534 / 559 |               534 / 548 |                          0 |
| 初回 1,000 件同期 |          6,035 / 7,540 |           7,509 / 8,454 |                     99,276 |
| 差分 100 件同期   |          1,679 / 1,759 |           1,723 / 1,723 |                      9,639 |

初回同期では各試行で 1,000 件を 100 件ずつ取得しました。差分同期では各試行 100 件を取得しました。同期 SELECT のプランで `events_user_cursor` と `items_vault` の利用を確認しました。初回同期の p50 は観測を有効にすると約 24% 増えました。応答時間の比較には `timing`、D1・IndexedDB・WS の件数比較には `profile` の結果を使います。

10,000 件、履歴 1,000 版、10 端末、追加 HTTP 遅延 100 ms の `profile` 1 試行でも、初回 10,999 イベント、差分 100 イベント、10 接続への配信と 2 端末の編集収束を確認しました。無操作の観測時間はこの試行だけ 1 秒に短縮しました。

## Cloudflare 上での計測

専用の検証環境で同じ操作を一種類ずつ実行し、操作名・試行数・UTC 開始/終了時刻を控えます。時間窓ごとに検証用 Worker、D1、DO、R2 に絞って集計を取得します。

- Workers の GraphQL `workersInvocationsAdaptive` からリクエスト数・エラー数・サブリクエスト数・CPU 分位を取得します。エッジで測った CPU と Chromium の応答時間を同じ時間窓の操作に対応させます。[Workers GraphQL 集計](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/)
- D1 の `d1AnalyticsAdaptiveGroups` からクエリ数・行数・クエリ時間を取得します。SQL 別の計画とページ件数はローカルプロファイルを参照します。[D1 メトリクス](https://developers.cloudflare.com/d1/observability/metrics-analytics/)
- DO の `durableObjectsInvocationsAdaptiveGroups` と `durableObjectsPeriodicGroups` で稼働・WS の指標を照合します。アイドル課金は対象時間窓の DO duration を使用し、HTTP 応答時間、接続時間、ローカルの待機時間と区別します。[Durable Objects メトリクス](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/) [Durable Objects 課金](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- R2 のクラス A/B 操作と保存量を同じ時間窓で取得します。このメモ負荷には添付操作がないため、ローカルの R2 操作は 0 件です。[R2 メトリクス](https://developers.cloudflare.com/r2/platform/metrics-analytics/)

利用量は操作の合計を `PERF_SAMPLES` で割って比較します。無操作時は `idle`、1 保存は `saveMemo` の集計を用います。テスト用の 1 セッションを解除・一覧・閲覧・保存各 1 回とアイドル 1 区間と定義し、1 日アクティブユーザー相当量は明示したセッション数（例では 1）を掛けます。これはテスト上の利用量で、請求額を算出する場合は検証環境の課金指標と契約プランを使います。

## PERF-02 同期取得のクエリ最適化（実装済み・ローカル計測済み）

`D1ItemRepository.pull()` は、対象範囲で入力カーソル以上の行を取得し、カーソルの巻き戻しとページのサイズを同じクエリで判定します。暗号文はページに含めるカーソルを主キーで読み取ります。通常のページは 3 → 2 クエリ、更新がない場合は 2 → 1 クエリです。最大 100 行の暗号文取得は D1 のバインド上限 100 個の範囲内です。[D1 の上限](https://developers.cloudflare.com/d1/platform/limits/)

実際に生成された SQL の `EXPLAIN QUERY PLAN` では、ページ候補の取得に `events_user_cursor` のカーソル範囲と `items_vault` を利用しました。個人保管庫は `vaults_user_kind`、共有保管庫は `vaults` の主キーで絞り込みます。変更前は巻き戻し判定・サイズ・暗号文の各クエリで対象アイテムのリストを作成していました。変更後は候補取得時の 1 回で、暗号文の取得は `INTEGER PRIMARY KEY` を利用し、並べ替え用の一時 B-tree やテーブルの全走査はありません。既存インデックスで改善を確認したため、`sync_events(item_id, cursor)` の追加は保留しました。

```sh
bun run build
bun --preload ./scripts/bun-compat.ts scripts/performance/sync-pull.ts > /tmp/veylo-perf02.json
```

変更前の `61f2a00` にも同じ計測スクリプトを配置して実行します。ローカル workerd / D1 に所有者 1 人分の合成イベントを作り、半分を個人保管庫、半分を共有保管庫に順番に配分します。各条件で個人保管庫と共有保管庫 1 個を照会します。差分は末尾 20 件、更新なしはその保管庫の最後のカーソルを指定します。p95 は計測フックを無効にした 40 試行の `/api/sync` 応答と JSON 検証の所要時間です。`rows_read` は別の試行で取得した D1 メタデータで、セッション・共有認可の照会を含む 1 リクエスト分です。各応答のイベント順、カーソル、`more` を期待値と照合します。

2026-11-18、Linux x64、Bun 1.4.4 の計測結果です。数値は変更前 → 変更後です。

| イベント / 共有数 | 保管庫 | 取得       | D1 `rows_read` |   p95（ms） |
| ----------------- | ------ | ---------- | -------------: | ----------: |
| 1,000 / 1         | 個人   | 初回ページ |    1,913 → 907 | 39.9 → 37.3 |
| 1,000 / 1         | 個人   | 差分 20 件 |    1,594 → 586 | 38.6 → 33.4 |
| 1,000 / 1         | 個人   | 更新なし   |    1,011 → 506 | 30.5 → 26.0 |
| 1,000 / 1         | 共有   | 初回ページ |    1,909 → 909 | 47.1 → 40.9 |
| 1,000 / 1         | 共有   | 差分 20 件 |    1,587 → 586 | 44.4 → 38.8 |
| 1,000 / 1         | 共有   | 更新なし   |      506 → 506 | 36.2 → 32.1 |
| 10,000 / 20       | 個人   | 初回ページ | 15,470 → 5,427 | 58.3 → 26.4 |
| 10,000 / 20       | 個人   | 差分 20 件 | 15,151 → 5,106 | 53.9 → 30.1 |
| 10,000 / 20       | 個人   | 更新なし   | 10,049 → 5,026 | 41.9 → 22.7 |
| 10,000 / 20       | 共有   | 初回ページ |  8,762 → 4,497 | 51.8 → 24.2 |
| 10,000 / 20       | 共有   | 差分 20 件 |  2,436 → 1,134 | 46.5 → 19.5 |
| 10,000 / 20       | 共有   | 更新なし   |      584 → 294 | 38.6 → 15.2 |

回帰テストは別の保管庫のイベントによるカーソルの欠番、対象範囲を超えたカーソルの拒否、ページの 100 件境界、大きい暗号文のバイト上限を確認します。本番 Cloudflare での `rows_read` と p95 は未計測です。
