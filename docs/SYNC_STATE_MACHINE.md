# 同期状態遷移と責務設計

Veylo の同期制御における状態遷移の単一所有者（Single Owner）、状態遷移図・遷移表、境界契約、および再接続・競合・認証変化時の復旧不変条件の正本です。全体のデータフローと暗号設計は [アーキテクチャ](ARCHITECTURE.md) と [認証・保管庫・復旧](AUTHENTICATION.md) を参照してください。

## 1. モジュール別の単一責務境界

| モジュール                                                                                            | 所有する責務                                                                                                                                                                                            | 持たない責務（他層への境界）                                      |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `packages/sync/src/index.ts`                                                                          | ブラウザ全体の同期ロック `withSyncLock("veylo-sync")`、IndexedDB outbox の集約・送信・ACK 照合・単調版管理・pull 適用                                                                                   | WebSocket 接続管理、UI ストア状態、鍵束/ワークスペース選択        |
| `apps/web/src/application/sync/vault-sync.client.ts`                                                  | `VaultSync`（同期コーディネーター）: 同期スケジューリング・合流、`push` / `pull` / `catchUp` 調整、CRDT 自動統合、公開状態遷移                                                                          | WebSocket の再接続タイマー直接操作、`VaultAccount` の認証処理     |
| `apps/web/src/application/managed-socket.client.ts`                                                   | `ManagedSocket`: WebSocket 接続寿命・URL 生成・`online` 復帰・指数バックオフ＋jitter・レート制限抑止・ping タイムアウト・再接続検証の世代隔離                                                           | 機能固有のメッセージ解釈、認証・承認・HTTP フォールバック判断     |
| `apps/web/src/application/sync/page-socket.client.ts`                                                 | `VaultSocket`: `ManagedSocket` 上のページ同期プロトコル（ACK・履歴・選択購読）、2 秒 HTTP フォールバック起動、Turnstile / セッション検証判断                                                            | IndexedDB へのイベント適用、ローカル outbox 管理                  |
| `apps/web/src/application/sync/vault-stream.client.ts`                                                | `VaultStream`: 選択購読ストリームからの差分適用・欠落追いつき（`catchUp`）・単調 `navigation-cursor` 管理                                                                                               | 同期ループのスケジューリング、ワークスペース/アカウント切替判断   |
| `apps/web/src/application/sync/vault-connections.client.ts`                                           | `watchVault` / `createVaultSocket` / `watchSelection`: 選択ページ購読、`stopWatching` 単一クリーンアップ所有                                                                                            | 独自の再接続タイマー、同期エラー状態の上書き                      |
| `apps/web/src/application/workspaces/vault-workspaces.client.ts`                                      | ワークスペース変更と切替、切替中（`changingWorkspace`）の遅延通知保持、必要時のみの差分同期                                                                                                             | 切替ごとの強制的な HTTP 全同期起動                                |
| `apps/web/src/application/pages/vault-pages.client.ts`                                                | `save` / `movePage` による書き込み列への暗号化保存と `{ push: true }` の明示的同期要求                                                                                                                  | 同期ループ自体の再試行制御                                        |
| `apps/web/src/application/account/vault-account-session.client.ts` / `vault-account-logout.client.ts` | クラウドセッション確立・切替（アカウント/端末一致検証）、別アカウント検知時のキュー/購読クリア、`logout()`（フラッシュ後の停止・サーバーセッション終了・メモリ破棄・DB クローズ）と `deleteLocalData()` | 暗号化データや未確認 `accountId` の永続残留、保存失敗時の無断破棄 |
| `apps/web/src/application/lifecycle/vault-lifecycle.client.ts`                                        | 保管庫の作成・解除・ロック、`lockVault()` 時の同期キュー初期化と平文/鍵破棄、`openLocalAccount` / `closeLocalAccount` によるローカル保管庫切替                                                          | ロック後のバックグラウンド通信継続                                |
| `apps/web/src/application/lifecycle/browser-lifecycle.client.ts`                                      | `subscribeVaultConnection` の購読スコープ（`userId:deviceId:workspaceId` かつ `!pendingKeys`）、オンライン・フォーカス再同期                                                                            | UI コンポーネント内での直接的な通信・タイマー管理                 |

## 2. 状態遷移

### 2.1 トランスポート / WebSocket（`VaultSocket`）

`VaultSocket` は通信路の確立（`Open`: `onopen` 到達）と同期利用可能状態（`Ready`: `status` フレーム受信により `checked === true` かつ `readyState === WebSocket.OPEN`）を区別します。

```mermaid
stateDiagram-v2
  [*] --> Closed
  Closed --> Connecting : "connect() / resume() / onOnline() (online & not rate-limited)"
  Connecting --> Open : "onopen (initial check + 60s heartbeat)"
  Open --> Ready : "receive status (checked=true, clear check/fallback timers)"
  Connecting --> Closed : "close (non-terminal, !navigator.onLine)"
  Open --> Closed : "close (non-terminal, !navigator.onLine)"
  Ready --> Closed : "close (non-terminal, !navigator.onLine)"
  Connecting --> Reconnecting : "close (non-terminal, non-RATE_LIMITED, !opened, online; >=2 consecutive -> fallback())"
  Open --> Reconnecting : "close (non-terminal, non-RATE_LIMITED, online)"
  Ready --> Reconnecting : "close (non-terminal, non-RATE_LIMITED, online)"
  Connecting --> RateLimited : "close 1008 RATE_LIMITED (online)"
  Open --> RateLimited : "close 1008 RATE_LIMITED (online)"
  Ready --> RateLimited : "close 1008 RATE_LIMITED (online)"
  Connecting --> Reconnecting : "1008 SESSION_EXPIRED / 4004 (verification required)"
  Connecting --> TerminalClosed : "close()"
  Open --> Reconnecting : "1008 SESSION_EXPIRED / 4004 (verification required)"
  Open --> TerminalClosed : "close()"
  Ready --> Reconnecting : "1008 SESSION_EXPIRED / 4004 (verification required)"
  Ready --> TerminalClosed : "close()"
  RateLimited --> Connecting : "retry timer (opened -> mode=none) or resume()/onOnline() after rateLimitedUntil"
  RateLimited --> VerifyingSession : "retry timer (!opened -> mode=session)"
  Reconnecting --> Connecting : "retry timer (mode=none) or resume()/onOnline()"
  Reconnecting --> VerifyingSession : "retry timer (SESSION_EXPIRED -> session / 4004 -> workspace / 4003 -> turnstile / !opened -> session)"
  VerifyingSession --> Connecting : "verifyReconnect ok -> connect()"
  VerifyingSession --> Reconnecting : "recoverable error while online -> scheduleRetry"
  VerifyingSession --> Closed : "recoverable error while offline (!navigator.onLine)"
  VerifyingSession --> TerminalClosed : "401 or !session.approved (403 DEVICE_APPROVAL_REQUIRED)"
  TerminalClosed --> Closed : "new watchVault() scope"
```

| 現在状態                        | トリガー / 条件                                                                            | 遷移先             | 動作・不変条件                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Closed`                        | `watchVault()` で生成、`connect()`                                                         | `Connecting`       | 接続開始時に 2 秒の HTTP フォールバックタイマー（`armFallback()`）を設定。2 秒経過時に `!ready && !stopped && navigator.onLine` なら `fallback()` を通知                                                                                                                                                                     |
| `Connecting`                    | `resume()`（`readyState === 0`）                                                           | `Connecting`       | 重複接続せず `armFallback()` で未確立時のフォールバックタイマーのみ保証                                                                                                                                                                                                                                                      |
| `Connecting`                    | `onopen`                                                                                   | `Open`             | `opened = true`、`upgradeFailures = 0`。初回 `check()`（`ping` 送信と 10 秒の `checkTimer`）と 60 秒間隔の `heartbeat` を開始。この時点では `checked === false`（`ready === false`）                                                                                                                                         |
| `Open`                          | `status` フレーム受信（`receiveStatus`）                                                   | `Ready`            | `checkTimer` と 2 秒の `fallbackTimer` を解除し、`checked = true`（`ready === true`）・`upgradeFailures = 0`・`delay = 1000` に更新して `callbacks.status` へ通知                                                                                                                                                            |
| `Connecting` / `Open` / `Ready` | 古いソケットからの遅延イベント                                                             | 状態維持           | `ManagedSocket` の `this.currentSocket !== socket` ガードで古いソケットの `open` / `message` / `close` を無視                                                                                                                                                                                                                |
| `Open` / `Ready`                | `error` フレーム受信（`receiveError`）                                                     | 状態維持 / 切断    | `mutationId` があれば該当 `pending`、`readId` があれば該当 `reads` の Promise を `ApiError` で reject（ID が存在しても該当 Promise がなければ無視）。どちらの ID もない場合のみ例外送出して `failed` 通知とソケット切断                                                                                                      |
| `Connecting` / `Open` / `Ready` | 検証必須・終端を除く `close`（`!navigator.onLine`）                                        | `Closed`           | `ManagedSocket.clearSocketTimers()` と `VaultSocket.clearFallback()` で各タイマーを解除し待機中 Promise を reject。オフラインのため再接続タイマーは予約せず、`onOnline()` / `resume()` まで待機                                                                                                                              |
| `Connecting`                    | 検証必須・終端・レート制限を除く `close`（`!opened` かつオンライン）                       | `Reconnecting`     | `ManagedSocket.clearSocketTimers()` と `VaultSocket.clearFallback()` で全タイマー（2 秒 `fallbackTimer` 含む）を解除し待機中 Promise を reject。2 回連続 `!opened` なら `fallback()` を通知。`code === 4003` は `mode = "turnstile"`、それ以外の `!opened` は `mode = "session"` で指数バックオフ（上限 30 秒 + ジッタ）予約 |
| `Open` / `Ready`                | 検証必須・終端・レート制限を除く `close`（`opened === true` かつオンライン）               | `Reconnecting`     | `ManagedSocket.clearSocketTimers()` と `VaultSocket.clearFallback()` で各タイマーを解除し待機中 Promise を reject。`code === 4003` は `mode = "turnstile"`、それ以外の確立済み切断は `mode = "none"` として指数バックオフ後に検証なしで直接 `connect()` へ遷移                                                               |
| `Connecting` / `Open` / `Ready` | `close`（`code === 1008` かつ `reason === "RATE_LIMITED"`、オンライン）                    | `RateLimited`      | `ManagedSocket.clearSocketTimers()`・`VaultSocket.clearFallback()` 後に `delay = 60000`・`rateLimitedUntil = Date.now() + 60000` を設定し、期限内の `resume()` / `reconnectNow()` を抑止。`!opened` は `mode = "session"`（2 回連続 `!opened` で `fallback()` 通知）、`opened` は `mode = "none"` で再接続を予約             |
| `Reconnecting` / `RateLimited`  | 再試行タイマー発火（検証あり、オンライン）                                                 | `VerifyingSession` | 必須検証、`4003` の Turnstile、その他の未確立時のセッション確認の順で優先。401 または `!session.approved`（403）で `TerminalClosed`、一時障害時はオンラインなら再試行・オフラインなら待機（`Closed`）                                                                                                                        |
| `Reconnecting` / `RateLimited`  | `resume()` / `onOnline()` / `reconnectNow()`（`now >= rateLimitedUntil` かつ必須検証なし） | `Connecting`       | 既存タイマーを解除し、`delay = 1000`・`upgradeFailures = 0` にリセットして即時 `connect()` を試行                                                                                                                                                                                                                            |
| `Connecting` / `Open` / `Ready` | `close()`                                                                                  | `TerminalClosed`   | タイマーと検証を破棄して再接続を停止                                                                                                                                                                                                                                                                                         |
| `Connecting` / `Open` / `Ready` | `1008 SESSION_EXPIRED` / `4004`                                                            | `Reconnecting`     | 現在の Cookie で `/api/me` の利用者・端末・承認を再確認するまで再接続を禁止。オンライン復帰や `resume()` も同じ検証を通す。`4004` はオンラインなら即時に共有状態を更新し、再接続前に所属を再確認する。所属を失っていた場合はオフライン中の切断でも検証後に共有状態を更新し、再接続しない                                     |

ページ同期と端末通知の再接続時は、Cookie 変更と同じ `veylo-session` の共有ロックを取得してから再確認します。交換中は新しい Cookie の適用を待ち、待機中に終了した接続や古い再試行世代は破棄します。端末失効の明示通知は待機せず処理します。

### 2.2 同期コーディネーター（`VaultSync`）

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Running : "sync() / request()"
  Running --> Coalesced : "new request() during iteration"
  Running --> DeferredSwitch : "changingWorkspace === true"
  DeferredSwitch --> Running : "clearChangingWorkspace -> syncAfterWorkspaceUpdate()"
  Coalesced --> Running : "loop next syncIteration with merged SyncWork"
  Running --> Synced : "iteration ok & no incomplete work & same scope/lockEpoch"
  Running --> KeyPending : "active workspace key receipt pending"
  KeyPending --> Running : "manual sync / metadata status / reconnect"
  Running --> Retrying : "background/recoverable error (not locked/stopped)"
  Retrying --> Running : "pollSync() / next sync request"
  Running --> Error : "foreground syncNow() rejects"
  Running --> Aborted : "locked / lockEpoch changed / account switched"
  Aborted --> Idle : "resetSyncQueue()"
```

| 状態 / 遷移元 | 条件                                                | 遷移先             | 動作・不変条件                                                                                   |
| ------------- | --------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------ |
| `Idle`        | `syncNow()` / `syncInBackground()` / `request()`    | `Running`          | タブ内で単一の `syncPromise` を共有                                                              |
| `Running`     | `changingWorkspace` 中に同期要求が到着              | `DeferredSwitch`   | 要求を破棄せず `pendingSyncVaultIds` へ保持し、ワークスペース切替完了後に再実行                  |
| `Running`     | 反復中に Socket 更新や `request({ push })` が到着   | `Coalesced`        | `absorbSocketUpdates()` により完了済み同期を重複実行せず、未完了更新のみ次反復へ合流             |
| `Running`     | `lockVault()` / 別アカウント切替 / `lockEpoch` 変化 | `Aborted`          | 例外（`"ロック"` 等）または未コミット中断。`publishSyncResult` は古い結果を状態・UI に反映しない |
| `Running`     | `KEY_REFRESH_REQUIRED` / メタデータ 422             | `Running` (再試行) | 鍵リフレッシュ後に元の `SyncWork`（`hydrate` / `page` / `push` / `updates`）を保持したまま再試行 |
| `Running`     | バックグラウンドでの一時的通信障害                  | `Retrying`         | 未完了の作業をキューへ戻し、次の同期要求で再試行。`syncNow()` からはエラーを呼び出し元へ伝播     |

同期中の `401 SESSION_EXPIRED` は別タブでの Cookie 交換でも起こります。ログアウトは排他ロック内で同期の終了を待つため、同期の再確認は共有ロックを待たずに取得します（`ifAvailable: true`）。取得できない場合は旧 Cookie で失効を判定せず、その回の同期を終了します。ロック競合時も `/api/me` の一時障害時も `SyncWork.verifySession` を保持し、ソケットが接続済みでも `pollSync()` で再試行します。確認成功までは鍵取得・未送信データの送信を保留します。同じ利用者と承認端末を確認して再開し、401 確定や利用者・端末の不一致では古い同期を終了します。明示的な端末失効はロック処理へ進みます。

同期完了は選択中ワークスペースの受信処理とアカウント内の送信対象・共有鍵受領状態を評価します。失効していないワークスペースに `keyPending` が残る場合は、未送信・未保存・競合がなくても `共有鍵の受領待ち` とし、完了を表示しません。鍵受領は通常の同期要求またはステータス通知で再試行し、鍵受領待ちのワークスペース以外の同期は継続します。非選択ワークスペースの全本文取得を保証する状態ではありません。

### 2.3 受信適用・競合復旧・鍵更新

HTTP / 選択購読の同期中に失敗すると、保存済みのバッチまでカーソルが進み、再試行の差分にそのページが含まれない場合があります。同じアカウント・保管庫の世代が開いている間は一覧の差分読み込みの前提を無効化し、次の一覧更新で対象保管庫をローカルから全件読み込みします。保存済みカーソルは戻さず、一覧の再構築後は差分読み込みに戻ります。

| ケース                          | 検知ポイント                    | 状態遷移・復旧動作                                                                                | データ保全不変条件                                                                       |
| ------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 遅延 ACK / 逆順イベント         | `packages/sync/src/index.ts`    | `event.version > latest.version` のときのみ `db.items.version` 更新、`> baseVersion` のみリベース | 後続編集の `queue` エントリや新しい版番号を遅延 ACK で巻き戻さない                       |
| 選択一覧カーソル逆行            | `VaultStream`                   | `navigation-cursor:<vaultId>` は単調増加時のみ更新、422 / 検証失敗時はカーソル更新なし            | 欠落や順不同イベントで既確認の一覧カーソルを後退させない                                 |
| `409` 競合（CRDT 共通履歴あり） | `VaultSync` / `mergeConflict`   | 両暗号文を復号して Yjs マージ後、`request({ push: true })` で新リビジョンを再暗号化・再送         | 元の `queue` / `conflicts` は書き込み・検証成功後の単一 IndexedDB トランザクションで確定 |
| `409` 競合（共通履歴なし）      | `packages/sync/src/index.ts`    | ローカルとリモートの両暗号文を `conflicts` ストアに保持                                           | ユーザー選択完了まで元の暗号文と履歴を保持し無断上書きしない                             |
| `422 KEY_REFRESH_REQUIRED`      | `VaultSync` / `VaultStream`     | 鍵束再取得と全チェック通過後に鍵世代を更新して元ワークを再実行                                    | 既存暗号文を検証できるまで新鍵束を確定しない（失敗時は `pendingKeys` 退避・原状保持）    |
| 検証失敗（改ざん・不正署名）    | `packages/sync` / `VaultStream` | 例外を返し `cursor`・`items`・`queue`・`conflicts` のトランザクションを確定しない                 | 元データ・outbox・確認済みカーソルを完全に保持                                           |

## 3. タイマー・リスナー・BroadcastChannel 所有ルール

1. **WebSocket タイマー（再接続・heartbeat・checkTimer・fallback）**: 接続共通タイマー（再接続・heartbeat・checkTimer）は `ManagedSocket`、2 秒 HTTP フォールバックタイマーは `VaultSocket` がそれぞれ所有し、`clearSocketTimers()`・ソケット参照一致（`this.currentSocket !== socket`）・再接続検証の世代一致（`retryGeneration`）で停止漏れと古い検証副作用を防止します。
2. **同期バックオフタイマー**: `VaultSync` のみが所有し、`resetSyncQueue()`・`lockVault()`・アカウント切替で確実にクリアします。
3. **選択・ストリーム購読**: `VaultConnections`（`watchVault` / `watchSelection`）が単一の `stopWatching` を保持し、`useVaultConnection` のスコープ（`${userId}:${deviceId}:${workspaceId}` かつ `!pendingKeys`）変更時および `clearPages` / `clearCloudSession` 時に必ず解放します。
4. **BroadcastChannel (`veylo-vault`) と世代隔離**:
   - 受信した `"lock"`・`"session"`・`"device-revoked"`・`"logout-start"`・`"logout"`・`"delete-local"` は他タブへ再送しません。
   - `"logout-start"`・`"logout"`・`"delete-local"` は対象 `accountId` が一致するタブのみを停止・初期化します。
   - 同期中であっても `lockEpoch` / `accountGeneration` / `sessionGeneration` により、完了後の状態公開・カーソル確定・遅延 `/api/me` 応答の書き戻しを抑止します。
   - 未バンドル状態でセッション失効を受信した場合は `accountId` もクリアします。
   - `logout()` 後も `veylo-account-<accountId>` の outbox と同期カーソルを保持するため、同一アカウントへの再ログイン時は `cursor=0` へ戻らず保存済みカーソルから差分同期を再開します。

## 4. 再試行・重複通信の前後比較（実測）

過去の再接続・ワークスペース切替・保存・Turnstile・端末失効・未選択時の read の比較値と条件は [当時の計測記録（固定コミット）](https://github.com/kenshiro41/veylo/blob/347cfababcde149d7c6727810a5cdfbd4bf28ef9/docs/SYNC_STATE_MACHINE.md) を参照してください（現行版の保証値ではありません）。

### 保存予算到達時の再送

HTTP と同期 WS の `429 WRITE_BUDGET_EXCEEDED` は未確定の保存です。競合解決・認証失効・ACK として処理せず、既存履歴、添付、未送信キューを保持します。利用者には端末データを消さず次の正時以降に同期を再試行するよう案内します。通常の同期契機で同じ mutation ID・添付 ID を再利用し、鍵や権限の変更は再検証します。WS 自体の `1008 RATE_LIMITED` による接続待機とは区別します。
