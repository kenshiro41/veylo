# 監視と障害追跡（Cloudflare Observability / PostHog Error Tracking）

ゼロ知識（E2EE）設計を維持したまま本番の障害検知・原因調査・容量予算管理を行うための正本です。バックエンドには **Cloudflare Observability**、フロントエンドには **PostHog Error Tracking** を使用します。

## 1. セキュリティ・プライバシー境界（ゼロ知識不変条件）

1. **送信禁止データ**
   - メモのタイトル・本文・タグ・階層順序、復号済みデータ、マスターパスワード、復旧キー、VMK / VAK / KEK / 端末秘密鍵、セッショントークン、WebAuthn / Turnstile 応答、同期暗号文ペイロード、IndexedDB の保存内容は一切送信しません。
2. **許可リスト方式のサニタイズ**
   - 任意の `error.message`、生スタックトレース文字列、`cause`、SQL と引数、Cookie / token、ユーザー ID・ページ ID・セッション ID、暗号文・平文メモ、URL（パス内のワークスペース ID・ページ ID、クエリ文字列、フラグメント `#invite=...` / `#v2.<requestId>.<secret>`（旧 `#approve-device=...`） / `#page=...` / `#file=...`）、`console` 出力、DOM 要素や入力値は機密混入を前提として送信・出力対象から除外します。
   - バックエンド・フロントエンドともに、固定の許可リストに登録された `operation`・`error_code`・`category`・`screen`、`app_version`、`environment`、ランダムな相関 ID（`correlation_id`）、および安全なバンドル内スタック位置情報のみを記録します。
   - フロントエンドのスタックトレースは `sanitizeStackFrames` と `before_send`（`sanitizePostHogEvent`）により、拡張機能（`chrome-extension://` 等）・クエリ・フラグメント・UUID を除去し、同一オリジンのビルド済みバンドルファイル名（`/assets/<chunk>.js` 等）、関数識別子、行番号・列番号（`lineno` / `colno`）のみを残します。ソース行本文（`context_line`）とローカル変数（`vars`）は送信しません。
3. **行動追跡・リプレイの無効化**
   - PostHog はフロントエンドの例外監視（`$exception` イベント）のみに限定します。
   - 次の設定を強制します: `autocapture: false`、`capture_pageview: false`、`capture_pageleave: false`、`disable_session_recording: true`、`disable_surveys: true`、`disable_persistence: true`、`disable_external_dependency_loading: true`、`person_profiles: "never"`、`$process_person_profile: false`、`$geoip_disable: true`（`?ip=0`）、`credentials: "omit"`。
   - 外部スクリプトの動的読み込みは行わず、CSP の `script-src` は変更しません。PostHog 有効時は送信先オリジン（`https://us.i.posthog.com` 等）のみを `connect-src` に追加します。
   - Cookie・`localStorage`・`sessionStorage` へ識別子を保存せず、タブ内メモリ上の一時 UUID のみを使用するため、行動追跡用の同意バナーは不要です。

## 2. バックエンド: Cloudflare Observability

### Cloudflare 設定

| 環境 | 設定ファイル                                                          | `observability` 設定                                                                                                                             |
| ---- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| dev  | [apps/web/deployment-settings.ts](../apps/web/deployment-settings.ts) | `enabled: true`、`redactQueryString: true`、`logs: { enabled: true, headSamplingRate: 1, invocationLogs: true }`、`traces.headSamplingRate: 1`   |
| prod | [apps/web/deployment-settings.ts](../apps/web/deployment-settings.ts) | `enabled: true`、`redactQueryString: true`、`logs: { enabled: true, headSamplingRate: 1, invocationLogs: true }`、`traces.headSamplingRate: 0.1` |

`redactQueryString: true` により、Cloudflare の Invocation Logs / Traces に記録されるリクエスト URL からクエリ文字列（`?workspace=...&cursor=...` 等）を自動除去します。

### 構造化ログのフィールドと分類

[apps/api/src/observability/log-failure.ts](../apps/api/src/observability/log-failure.ts) から JSON 形式で出力します。

| フィールド       | 内容                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `level`          | `"error"`（サーバー障害・500）、`"warn"`（同期競合・ロールバック・認証失敗・レート制限等の拒否）、`"info"`（サンプリングされた正常系）                                   |
| `operation`      | `api_request` / `auth_verify` / `turnstile_verify` / `sync_pull` / `sync_push` / `sync_notify` / `ws_connect` / `ws_push` / `ws_read` / `ws_broadcast` / `ws_connection` |
| `error_code`     | 固定の障害・拒否コード（`API_REQUEST_FAILED`、`WS_SYNC_FAILED`、`SYNC_CONFLICT`、`SYNC_ROLLBACK`、`KEY_REFRESH_REQUIRED`、`PASSKEY_INVALID` 等）または `null`            |
| `app_version`    | ルート `package.json` の `version`                                                                                                                                       |
| `environment`    | `"production"`（HTTPS 本番オリジン）または `"development"`                                                                                                               |
| `correlation_id` | リクエスト / WebSocket メッセージ単位でサーバーが新規生成するランダム UUID（ユーザー ID・ページ ID・セッション ID とは無関係。応答ヘッダー `X-Correlation-Id` にも付与） |
| `status`         | HTTP または WebSocket 処理のステータスコード（200, 401, 403, 409, 422, 429, 500 等）                                                                                     |
| `duration_ms`    | 同期 ACK 遅延・リクエスト処理時間（ミリ秒）                                                                                                                              |
| `d1_writes`      | 同期変更の D1 書き込み回数（保存確定時 `1`、競合・読み取り時 `0`）                                                                                                       |
| `reconnect`      | WebSocket 接続が再接続（`true`）か初回接続（`false`）か                                                                                                                  |

### サンプリング

- **エラー（`level: "error"`）および拒否・競合（`level: "warn"`）**: 100%（全件記録）。
- **高頻度の正常系（`level: "info"` の `sync_pull` / `sync_push` / `ws_connect` / `ws_push` / `ws_read`）**: アプリケーション層で 5%（`0.05`）サンプリングし、同期 ACK 遅延（`duration_ms`）と `d1_writes` の分布を把握しつつログ量を抑えます。
- **トレース（`traces`）**: 本番 `traces.headSamplingRate: 0.1`（10%）。

## 3. フロントエンド: PostHog Error Tracking

### 環境変数

ビルド時（Cloudflare Workers Builds または `.env`）に設定します。未設定または非本番ビルド（`import.meta.env.PROD === false`）では自動的に無効化され、通信は一切発生しません。

| 変数名                     | 必須 | 既定値                     | 説明                                                                                          |
| -------------------------- | ---- | -------------------------- | --------------------------------------------------------------------------------------------- |
| `VITE_POSTHOG_KEY`         | 任意 | なし（未設定時は無効）     | PostHog Project API Key（`phc_` で始まる書き込み専用トークン。`phx_` 個人キーは拒否）         |
| `VITE_POSTHOG_HOST`        | 任意 | `https://us.i.posthog.com` | PostHog Ingestion ホスト（HTTPS のみ許可。EU リージョンは `https://eu.i.posthog.com`）        |
| `VITE_POSTHOG_SAMPLE_RATE` | 任意 | `1`                        | フロントエンド例外のサンプリング率（`0` 〜 `1`）                                              |
| `POSTHOG_HOST`             | 任意 | なし                       | 動的 SSR シェル応答の CSP `connect-src` にカスタム PostHog ホストを追加する場合の Worker 変数 |

### 捕捉対象と分類コード

[apps/web/src/application/observability/error-tracking.client.ts](../apps/web/src/application/observability/error-tracking.client.ts) および [apps/web/src/ui/error-boundary.client.tsx](../apps/web/src/ui/error-boundary.client.tsx) で次を捕捉します。

| `category`       | `operation` 例                                        | 主な `error_code`                                                                                                                                                                                                            |
| ---------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime`        | `uncaught_error` / `unhandled_rejection`              | `UNCAUGHT_EXCEPTION`、`UNHANDLED_REJECTION`                                                                                                                                                                                  |
| `react_boundary` | `react_render`                                        | `REACT_ERROR_BOUNDARY`                                                                                                                                                                                                       |
| `indexeddb`      | `idb_save` / `backup_export` / `backup_restore`       | `IDB_QUOTA_EXCEEDED`、`IDB_TRANSACTION_FAILED`、`IDB_STORAGE_FAILED`、`BACKUP_EXPORT_FAILED`、`BACKUP_RESTORE_FAILED`                                                                                                        |
| `crypto`         | `crypto_decrypt` / `crypto_verify`                    | `CRYPTO_OPERATION_FAILED`、`CRYPTO_UNAUTHENTICATED_ITEM`、`CRYPTO_INVALID_PAGE_PAYLOAD`、`CRYPTO_UNAUTHENTICATED_NAVIGATION`、`CRYPTO_KEY_ROLLBACK_DETECTED`、`CRYPTO_KEY_TAMPER_DETECTED`                                   |
| `service_worker` | `sw_register` / `sw_update`                           | `SW_REGISTER_FAILED`、`SW_UPDATE_FAILED`                                                                                                                                                                                     |
| `sync`           | `sync_pull` / `sync_push` / `sync_stream` / `sync_ws` | `SYNC_HTTP_5XX`、`SYNC_CONFLICT`、`SYNC_ROLLBACK`、`SYNC_MUTATION_REUSE`、`SYNC_KEY_REFRESH_REQUIRED`、`SYNC_CURSOR_MISMATCH`、`SYNC_WS_PROTOCOL_ERROR`、`SYNC_WS_TIMEOUT`、`SYNC_ATTACHMENT_TAMPER_DETECTED`、`SYNC_FAILED` |

すべてのイベントに `app_version`（および `$release`）、`environment`（`"production"`）、`screen`（`"loading"` / `"setup"` / `"locked"` / `"workspace"` 等）を付与し、リリースバージョン・環境単位で障害や回帰を絞り込めます。

### クライアント側レート制限・重複抑止

- **同一 Error インスタンスの重複防止**: `WeakSet` により、下位層と上位 UI 通知の両方を通過した同一例外オブジェクトは 1 回だけ記録します。
- **同一フィンガープリントのクールダウン**: `${category}:${operation}:${error_code}` が同一の例外は 10 秒間（`dedupeWindowMs: 10000`）重複送信を抑止します。
- **スライディングウィンドウ上限**: 1 セッションあたり 1 分間につき最大 20 件（`maxEventsPerWindow: 20`、`windowMs: 60000`）に制限し、無限ループ等によるイベント急増を防ぎます。

## 4. 無料枠・保持期間・超過課金防止の運用手順

### Cloudflare Observability

- **無料枠**:
  - Workers Free: **200,000 テレメトリイベント / 日**（超過時は翌日まで新規イベント収集が停止し、自動課金は発生しません）。
  - Workers Paid: **20,000,000 イベント / 月**を含み、超過分は $0.60 / 100 万イベント。
- **保持期間**:
  - Workers Logs は Free **3 日間**、Paid **7 日間**（無料枠・保持期間・料金体系は変更され得るため、運用時は公式ドキュメントの最新仕様を確認してください）。[Workers Logs の料金と保持期間](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#pricing)
- **監視・課金管理**:
  - Cloudflare ダッシュボードの **Workers & Pages → Observability** で `error_code != null`、`operation`、`app_version`、`duration_ms` をクエリして障害と同期遅延を確認します。
  - **Workers & Pages → Plans / Usage**（Paid プラン利用時は **Billing → Billing Notifications**）で使用量アラートを設定し、イベント量が増加した場合は `apps/web/deployment-settings.ts` の `traces.headSamplingRate`（現在 `0.1`）の引き下げまたは `logs.invocationLogs: false` への変更で調整します。

### PostHog Error Tracking

- **無料枠**: **100,000 `$exception` イベント / 月**まで無料。
- **保持期間**: PostHog Cloud 無料枠は **1 年間**（プロジェクト設定の Data Retention に従います）。
- **監視・超過課金防止**:
  - **Organization Settings → Billing → Billing limits** で Error Tracking の月次上限（または無料枠内のハードキャップ）と 80% 到達時のメール通知を設定します。
  - **Project Settings → Error Tracking** で Autocapture / Session Replay / Console log capture のリモート設定も無効のまま維持し、**Data Management** で不要な GeoIP / Person Profile 作成が無効であることを確認します。

### 保存容量と接続の予算

公開前に対象アカウントのプラン、DB ごとの容量上限、共有の利用枠、承認済みの月額予算を記録します。各メーターの予算はサービス上限と承認済み枠の小さい方を採用し、承認された超過枠がない R2 Standard は無料枠を使用します。

- **初期の運用目安**: 使用率 **60% で警告、80% で対処**。直近 7 日の増加率から 14 日以内に上限到達が見込まれる場合も警告します。
- **確認頻度**: 日次で確認し、警告後は当日の残余と翌日以降の見通しを確認します。

| 対象    | 確認方法                                                                                                                                                               | 警告時の調査                                                                                                                                                                                                                 |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1      | DB の実サイズ、D1 Row Metrics の読み取り・書き込み。DB 個別とアカウント全体、日次・月次の枠をそれぞれ照合する。アプリログの `d1_writes` は索引を含む課金行数と別の値。 | 履歴増加と失敗率を確認し、利用拡大・追加インポートの見直しや容量確保を優先する。既存の同期履歴は保持する。                                                                                                                   |
| R2      | バケットの保存バイト、日次ピークから算出した GB-month、Class A / B。棚卸し時は D1 と R2 の差分件数・バイトのみ記録する。                                               | 未登録候補と登録済みの実体欠落を区別する。欠落は整合する D1 / R2 の検証済みバックアップからの復元対象とする。孤立候補は作成直後の登録と競合し得るため読み取り専用で調査する。                                                |
| DO / WS | namespace のリクエスト・実行時間、Hibernation 中の受信イベント、接続失敗・再接続率。接続ログは同時接続数の代替に使わない。                                             | 個別ルームのピークは現行アプリで集計していない。接続上限を決める前に、隔離ルームでピークと配信・照合時の CPU・遅延を測定する。上限を導入する場合は既存ソケットを維持し、拒否された接続で HTTP 同期と outbox 再送を確認する。 |

- **ローカル検証**: 合成データと `bun run test:cloudflare` を使用します。閾値判定は 59%・60%・79%・80%、日次・月次の切り替わり、メトリクス欠落を確認し、個別ルームの確認には同期・再接続ケースを使用します。棚卸し検証ではローカルの D1 / R2 に登録済み・未登録・実体欠落を各 1 件用意し、差分件数・バイトおよびオブジェクトが保持されたままであることを確認します。
- **未検証事項**: 運用閾値は検証開始時の目安であり、ダッシュボードでの通知設定および本番での発報は未検証です。
- **参照**: 容量・課金モデルの根拠は [#17 のモデル](performance-history/2026-11-26-storage-capacity.md) を参照してください。[D1 Row Metrics](https://developers.cloudflare.com/d1/platform/pricing/#billing-metrics) · [R2 Metrics](https://developers.cloudflare.com/r2/platform/metrics-analytics/) · [DO Metrics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)

### 認証済み利用者の保存予算

新規保存の増加速度を D1 の時計で UTC 毎正時に区切ります。下表は初期の製品上限です。保有総量や課金額は上記のサービス全体の予算で別に判断します。

| 保存対象                    | 操作者ごと / 時 | 保管庫ごと / 時 | 計上単位                                  |
| --------------------------- | --------------- | --------------- | ----------------------------------------- |
| D1 同期履歴・外部閲覧リンク | 64 MiB          | 128 MiB         | 暗号化済みアイテムまたは共有暗号文の JSON |
| R2 添付                     | 128 MiB         | 256 MiB         | 登録する暗号化済み添付の JSON             |

- 外部閲覧リンクは発行者ごとに有効なものを最大 100 件とし、添付を含めて通常の HTTP 本文上限を適用します。
- 各 JSON の UTF-8 バイト数を最低 8 KiB として数えます。小さい変更でも行・索引・通知が増えるためです。操作者は全端末・全保管庫で合算し、共有では編集者本人と対象 workspace の両方に課します。所有者の個人枠は消費しません。1 人では共有枠の半分までで、複数人が合算で使い切る可能性は残ります。
- 小さい編集は毎時最大 8,192 件、平均 64 KiB の履歴なら 1,024 件です。通常編集とオフライン復帰を許容しつつ、大きなスナップショットの連続保存を抑えます。Notion の展開上限 64 MiB は Base64 化だけで約 86 MiB になるため添付に広い枠を設けました。ページ変換後の増幅や長期の未送信分は複数時間にまたがり得ます。鍵変更後の再暗号化分も同じ順序で再送します。
- HTTP は既存の IP 枠に加え、認証した利用者別に同期取得・保存・添付取得・登録を各 300 回/60 秒に分離します。同期 WS は端末横断で利用者別 300 フレーム/60 秒、端末承認 WS は従来の別枠です。Cloudflare の PoP（拠点）ごとの近似制限であり、再送も試行として数えます。HTTP 通常・同期 WS は 1,100,000 B、添付 HTTP は 7,100,000 B までです。DO は本文を永続化しません。接続数だけでは配信負荷を判断できず、共有参加者が他の接続を締め出すためルーム一律の接続拒否は採用しません。
- 新規保存の拒否は HTTP / WS の 429 `WRITE_BUDGET_EXCEEDED` です。既存ログの `error_code` を操作別・時間別に集計し、`RATE_LIMITED` と区別します。添付は `api_request`、履歴は `sync_push` / `ws_push` です。正時を越えて拒否が続く場合は日次確認を待たず、上記の D1・R2・DO 使用率、失敗率と増加傾向を照合し、容量確保や新規利用の抑制を判断します。個別 ID・オブジェクト名・本文をログに追加しません。
- 警告だけでは急増に間に合わず、全員共通の書き込み停止は他の利用者の復帰を妨げます。各保存の確定時に局所的に制限し、累積容量は運用警告と管理者対応を継続します。時間境界を挟んだ連続使用、多数のアカウント、長期的な増加、課金枠の枯渇を防ぐ保証はありません。本番の容量・通知設定は #18、保存保持と棚卸しは #17、端末の空き容量は #250 の範囲です。
