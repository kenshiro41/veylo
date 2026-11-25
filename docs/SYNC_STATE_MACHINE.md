# 同期状態遷移と責務設計

Veylo の同期制御における**状態遷移の単一所有者（Single Owner）**、**状態遷移表・状態図**、**境界契約**、および**再接続・競合・認証変化時の復旧不変条件**を定義します。全体のデータフローと暗号設計は [アーキテクチャ](ARCHITECTURE.md) と [認証・保管庫・復旧](AUTHENTICATION.md) を参照してください。

## 1. モジュール別の単一責務境界

| モジュール                                                       | 所有する責務                                                                                                                 | 持たない責務（他層への境界）                                    |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `packages/sync/src/index.ts`                                     | ブラウザ全体の同期ロック `withSyncLock("veylo-sync")`、IndexedDB outbox の集約・送信・ACK 照合・単調版管理・pull 適用        | WebSocket 接続管理、UI ストア状態、鍵束/ワークスペース選択      |
| `apps/web/src/application/sync/vault-sync.client.ts`             | `VaultSync`（同期コーディネーター）: 同期スケジューリング・合流、push/pull/catchUp 調整、CRDT 自動統合、公開状態遷移         | WebSocket の再接続タイマー直接操作、`VaultAccount` の認証処理   |
| `apps/web/src/application/sync/page-socket.client.ts`            | `VaultSocket`: WebSocket 接続寿命、指数バックオフ、Turnstile/401 検証再接続、429 抑止、HTTP フォールバック起動               | IndexedDB へのイベント適用、ローカル outbox 管理                |
| `apps/web/src/application/sync/vault-stream.client.ts`           | `VaultStream`: 選択購読ストリームからの差分適用・欠落追いつき（`catchUp`）・単調 `navigation-cursor` 管理                    | 同期ループのスケジューリング、ワークスペース/アカウント切替判断 |
| `apps/web/src/application/vault-core.client.ts`                  | `watchVault` / `createVaultSocket` / `watchSelection`: 選択ページ購読、`stopWatching` 単一クリーンアップ所有                 | 独自の再接続タイマー、同期エラー状態の上書き                    |
| `apps/web/src/application/workspaces/vault-workspaces.client.ts` | ワークスペース変更と切替、切替中（`changingWorkspace`）の遅延通知保持、必要時のみの差分同期                                  | 切替ごとに強制的な HTTP 全同期を起動しない                      |
| `apps/web/src/application/pages/vault-pages.client.ts`           | `save` / `movePage` による書込み列への暗号化保存と `{ push: true }` の明示的同期要求                                         | 同期ループ自体の再試行制御                                      |
| `apps/web/src/application/account/vault-account.client.ts`       | クラウドセッション確立・切替（アカウント/端末一致検証）、別アカウント検知時のキュー/購読クリア                               | 暗号化データや未確認 `accountId` の永続残留                     |
| `apps/web/src/application/lifecycle/vault-lifecycle.client.ts`   | 保管庫の作成・解除・ロック、`lockVault()` 時の同期キュー初期化と平文/鍵破棄                                                  | ロック後のバックグラウンド通信継続                              |
| `apps/web/src/application/lifecycle/browser-lifecycle.client.ts` | `subscribeVaultConnection` の購読スコープ（`userId:deviceId:workspaceId` かつ `!pendingKeys`）、オンライン・フォーカス再同期 | UI コンポーネント内での直接的な通信・タイマー管理               |

## 2. 状態遷移

### 2.1 トランスポート / WebSocket（`VaultSocket`）

```mermaid
stateDiagram-v2
  [*] --> Closed
  Closed --> Connecting : "connect() / resume() (not rate-limited)"
  Connecting --> Open : "onopen (arm keepalive)"
  Connecting --> Reconnecting : "close / !opened (count upgradeFailures)"
  Open --> Reconnecting : "unexpected close (armFallback 2000ms)"
  Open --> TerminalClosed : "close 4001/4003/4401/4403 or close()"
  Open --> RateLimited : "error 429 (set rateLimitedUntil)"
  RateLimited --> Connecting : "onOnline() / retry after rateLimitedUntil"
  Reconnecting --> VerifyingSession : "2x !opened failures -> fallback()"
  VerifyingSession --> Connecting : "check() ok -> connect()"
  VerifyingSession --> FallbackHTTP : "Turnstile unverified or offline"
  VerifyingSession --> TerminalClosed : "401/403 (AUTH_REQUIRED / REVOKED)"
  FallbackHTTP --> Connecting : "resume() / onOnline() / reconnectNow()"
  TerminalClosed --> Closed : "new watchVault() scope"
```

| 現在状態                    | トリガー / 条件                                 | 遷移先             | 動作・不変条件                                                                           |
| --------------------------- | ----------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------- |
| `Closed`                    | `watchVault()` で生成、`connect()`              | `Connecting`       | `rateLimitedUntil > now` ならアップグレードせず遅延タイマーで再評価                      |
| `Connecting`                | `onopen`                                        | `Open`             | `upgradeFailures` と `fallbackTimer` を解除し、keepalive を開始                          |
| `Connecting` / `Open`       | 古いソケットからの遅延イベント                  | 状態維持           | `this.socket !== socket` ガードで古いソケットの `close` / `message` を無視               |
| `Connecting`                | `close` 発生（`!opened`）                       | `Reconnecting`     | 2回連続 `!opened` なら `fallback()` 起動、それ以外は指数バックオフ再接続                 |
| `Open`                      | 非正常 `close`（`4001`/`4003`/`4401`/`4403`外） | `Reconnecting`     | `armFallback(2000)` を設定。接続が2秒以内に復旧しなければ HTTP `fallback` を通知         |
| `Reconnecting`              | `verifyAndReconnect` 実行                       | `VerifyingSession` | Turnstile 失敗時は `connect()` を呼ばず停止。`/api/keys` で 401/403 ならセッションクリア |
| `Open`                      | `error` フレーム（`status === 429`）            | `RateLimited`      | `rateLimitedUntil` を設定し即座の再接続を抑制、`onSync` でバックオフ待機                 |
| `Open` / `Connecting`       | `close(1000)` または禁止コード（4401 等）       | `TerminalClosed`   | すべてのタイマー（reconnect / keepalive / fallback）を停止し再接続しない                 |
| `Reconnecting` / `Fallback` | `resume()` / `onOnline()` / `reconnectNow()`    | `Connecting`       | `socket.readyState === 0` の重複接続は避けつつ即時接続を試行                             |

### 2.2 同期コーディネーター（`VaultSync`）

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Running : "sync() / request()"
  Running --> Coalesced : "new request() during iteration"
  Running --> DeferredSwitch : "changingWorkspace === true"
  DeferredSwitch --> Running : "clearChangingWorkspace -> syncAfterWorkspaceUpdate()"
  Coalesced --> Running : "loop next syncIteration with merged SyncWork"
  Running --> Synced : "iteration ok & no queued updates & same scope/lockEpoch"
  Running --> Retrying : "background/recoverable error (not locked/stopped)"
  Retrying --> Running : "exponential backoff timer (retryScheduled)"
  Running --> Error : "foreground syncNow() rejects"
  Running --> Aborted : "locked / lockEpoch changed / account switched"
  Aborted --> Idle : "resetSyncQueue()"
```

| 状態 / 遷移元 | 条件                                                | 遷移先             | 動作・不変条件                                                                                   |
| ------------- | --------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------ |
| `Idle`        | `syncNow()` / `syncInBackground()` / `request()`    | `Running`          | タブ内で単一の `syncPromise` を共有                                                              |
| `Running`     | `changingWorkspace` 中に同期要求が到着              | `DeferredSwitch`   | 要求を破棄せず `pendingSyncVaultIds` へ保持し、ワークスペース切替完了後に再実行                  |
| `Running`     | 反復中に Socket 更新や `request({ push })` が到着   | `Coalesced`        | `absorbSocketUpdates()` により同じ完了済み同期を重複実行せず、未完了更新だけ次反復へ合流         |
| `Running`     | `lockVault()` / 別アカウント切替 / `lockEpoch` 変化 | `Aborted`          | 例外（`"ロック"` 等）または未コミット中断。`publishSyncResult` は古い結果を状態・UI に反映しない |
| `Running`     | `KEY_REFRESH_REQUIRED` / メタデータ 422             | `Running` (再試行) | 鍵リフレッシュ後に元の `SyncWork`（`hydrate`/`page`/`push`/`updates`）を保持したまま再試行       |
| `Running`     | バックグラウンドでの一時的通信障害                  | `Retrying`         | `syncStatus: "error"` として再試行タイマーを予約。`syncNow()` からはエラーを呼び出し元へ伝播     |

### 2.3 受信適用・競合復旧・鍵更新

| ケース                          | 検知ポイント                    | 状態遷移・復旧動作                                                                                | データ保全不変条件                                                                     |
| ------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 遅延 ACK / 逆順イベント         | `packages/sync/src/index.ts`    | `event.version > latest.version` のときのみ `db.items.version` 更新、`> baseVersion` のみリベース | 後続編集の `queue` エントリや新しい版番号を遅延 ACK で巻き戻さない                     |
| 選択一覧カーソル逆行            | `VaultStream`                   | `navigation-cursor:<vaultId>` は単調増加時のみ更新、422 / 検証失敗時はカーソル更新なし            | 欠落や順不同イベントで既確認の一覧カーソルを後退させない                               |
| `409` 競合（CRDT 共通履歴あり） | `VaultSync` / `mergeConflict`   | 両暗号文を復号して Yjs マージ後、`request({ push: true })` で新リビジョンを再暗号化・再送         | 元の `queue` / `conflicts` は書込み・検証成功後の単一 IndexedDB トランザクションで確定 |
| `409` 競合（共通履歴なし）      | `packages/sync/src/index.ts`    | ローカルとリモートの両暗号文を `conflicts` ストアに保持                                           | ユーザー選択完了まで元の暗号文と履歴を保持し無断上書きしない                           |
| `422 KEY_REFRESH_REQUIRED`      | `VaultSync` / `VaultStream`     | 鍵束再取得と全チェック通過後に鍵世代を更新して元ワークを再実行                                    | 既存暗号文を検証できるまで新鍵束を確定しない（失敗時は `pendingKeys` 退避・原状保持）  |
| 検証失敗（改ざん・不正署）      | `packages/sync` / `VaultStream` | 例外を返し `cursor`・`items`・`queue`・`conflicts` のトランザクションを確定しない                 | 元データ・outbox・確認済みカーソルを完全に保持                                         |

## 3. タイマー・リスナー・BroadcastChannel 所有ルール

1. **WebSocket タイマー（再接続・keepalive・fallback）**: `VaultSocket` のみが所有し、`clearSocketTimers()` と世代一致チェック（`this.socket !== socket`）で停止漏れを防止。
2. **同期バックオフタイマー**: `VaultSync` のみが所有し、`resetSyncQueue()`・`lockVault()`・アカウント切替で確実にクリア。
3. **選択・ストリーム購読**: `VaultCore`（`watchVault` / `watchSelection`）が単一の `stopWatching` を保持し、`useVaultConnection` のスコープ（`${userId}:${deviceId}:${workspaceId}` かつ `!pendingKeys`）変更時および `clearPages` / `clearCloudSession` 時に必ず解放。
4. **BroadcastChannel (`veylo-vault`)**: 受信した `"lock"`・`"session"` は他タブへ再送せず、同期中であっても `lockEpoch` により完了後の状態公開とカーソル確定を抑止。未バンドル状態でセッション失効を受信した場合は `accountId` もクリア。

## 4. 再試行・重複通信の前後比較（実測）

Chromium テスト環境で同一の 6 シナリオを決定論的に実行し、修正前（ベースラインコミット `a14cea3`）と修正後を計測した結果です。

| シナリオ                           | 指標                                              | 修正前 (`a14cea3`) |                修正後 | 変化理由                                                                                       |
| ---------------------------------- | ------------------------------------------------- | -----------------: | --------------------: | ---------------------------------------------------------------------------------------------- |
| **1. 再接続と同期 (`reconnect`)**  | HTTP リクエスト総数                               |                  5 |                     0 | WS の差分・書込みが `absorbSocketUpdates` と選択購読で完結し、冗長な HTTP 再取得を廃止         |
|                                    | 内訳（`keys` / `workspaces` / `sync` POST / GET） |      1 / 1 / 1 / 2 |         0 / 0 / 0 / 0 | 初回 WS 再接続時の HTTP 二重走査を解消                                                         |
|                                    | `syncIterations`                                  |                  3 |                     2 | 重複していた同期ループ反復を削減                                                               |
|                                    | `wsFramesSent`                                    |                  2 |                     3 | 1 ping + 1 mutation + 1 選択購読 `read`（`refresh()` が `null -> item.id` を自動選択したため） |
| **2. ワークスペース切替**          | HTTP リクエスト総数                               |                  3 |                     0 | 切替先が WS 接続で管理できている場合は `/api/keys`, `/api/workspaces`, `/api/sync` を叩かない  |
|                                    | `wsUpgrades` / `wsPings` / `wsReads`              |          1 / 1 / 0 |             1 / 1 / 0 | 不要な `null` 選択 `read`（`pageId: ""`）を発生させず ping のみで照合                          |
| **3. タイトル編集・保存 (`push`)** | HTTP リクエスト総数                               |                  0 |                     0 | WS 経由で単一保存を完結                                                                        |
|                                    | `wsFramesSent`                                    |                  1 |                     1 | 不要な追従フレームなし                                                                         |
|                                    | `syncIterations`                                  |                  2 |                     1 | WS push 中の更新通知が自分自身の 2 周目反復を誘発する二重ループを解消                          |
| **4. Turnstile 検証失敗時**        | `turnstileStatusCalls`                            |                  3 |                     3 | 検証確認は実施                                                                                 |
|                                    | `totalWsUpgrades`                                 |                  4 |                     1 | Turnstile 未通過時の即時再接続ループ（`finally` の `connect()`）を停止                         |
|                                    | `doomedUpgradesAfterInitial`                      |                  3 |                     0 | 初回切断後の無駄な WS 接続試行を **3 → 0** に削減                                              |
| **5. 401/失効ループ (15 秒間)**    | `upgradeAttemptsAfterDisconnect`                  |                  3 |                     2 | 2 回連続 `!opened` 失敗でフォールバック検査へ移行                                              |
|                                    | `keysCalls` / `sessionCleared`                    |        0 / `false` | 1 / `true` (`3100ms`) | `/api/keys` でセッション失効を検知し約 3.1 秒でセッションを明示クリア・無限再試行を停止        |
| **6. ページ未選択時の `read`**     | `invalidEmptyReadFrames`                          |                  1 |                     0 | `pageId: ""` を `null` に正規化し不正フレーム送信を **1 → 0** へ解消                           |
|                                    | `error400Responses`                               |                  1 |                     0 | サーバー側からの `400` バリデーションエラー応答を根絶                                          |
