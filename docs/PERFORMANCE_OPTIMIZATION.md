# Veylo パフォーマンス最適化ロードマップ

**作成日:** 2026-11-18  
**対象:** Veylo（GitHub `kenshiro41/veylo`、調査時 `package.json` は `v0.1.62`）  
**対象領域:** Cloudflare Workers / Durable Objects（DO）/ D1 / WebSocket / HTTP / IndexedDB（Dexie）/ Yjs・CRDT / E2EE / React・TanStack Start / バンドル・PWA  
**目的:** **ユーザー体感速度・同期の正確性・Cloudflareの利用量・スケーラビリティを同時に改善する。**

> **重要:** リポジトリの一部ファイルを読んだ時点の静的レビューであり、全コードパス・本番メトリクス・実データ分布を監査したわけではない。表の「確認済み」は記載した呼び出し・実装を確認した意味で、**実際の性能問題が計測で証明されたことを意味しない**。「要計測」は改善候補。最適化の採否はベンチマーク、クエリプラン、回帰テストで決める。

## 0. 優先度のルールと実施順

- **P0（最初に着手）:** 計測基盤、および同期・DB・通信でコストと遅延が連鎖するホットパス。
- **P1（次に着手）:** データ増大・共同編集・操作体感に直結する部分。
- **P2（効果を測って採用）:** 特定条件で有効なインデックス、レンダリング、転送・メモリ最適化。
- **P3（規模拡大で検討）:** アーキテクチャ変更、ストレージ階層化、強い複雑化を伴う最適化。

**実装の推奨順:** 計測 → クエリ計画/インデックス → 同期取得 → WebSocket認証・通知経路 → 同期送受信バッチ化 → IndexedDB → Yjs/エディタ → UI/暗号処理 → 継続的運用。

## 1. 全体優先度一覧（横断）

| ID      | 優先   | 領域           | タスク                                                          | 確認状況                  | 主な期待効果                              |
| ------- | ------ | -------------- | --------------------------------------------------------------- | ------------------------- | ----------------------------------------- |
| PERF-01 | **P0** | 計測           | 操作別のWorkers・D1・DO・WS・IndexedDB計測と負荷試験            | 要計測                    | 最適化判断の根拠                          |
| PERF-02 | **P0** | D1             | `sync_events`同期取得クエリ・既存インデックスの実行計画最適化   | 実装確認済み              | rows read・同期遅延削減                   |
| PERF-03 | **P0** | D1             | `workspace_members`逆方向JOIN用インデックスの検証               | 実装確認済み              | 共有空間一覧/承認済みセッション取得の改善 |
| PERF-04 | **P0** | DO/D1          | WSメッセージごとの認証DBアクセスとbroadcast時のD1取得を最適化   | 実装確認済み              | D1リクエスト・行読取削減                  |
| PERF-05 | **P0** | Workers/DO     | HTTP同期成功ごとのDO通知・認可確認の呼び出し数削減              | 実装確認済み              | DO起動/呼出・D1処理削減                   |
| PERF-06 | **P0** | 同期           | `pull()`の3段階処理・不要な空同期・ページ分割の計測と改善       | 実装確認済み              | API/DB呼び出し・初回同期短縮              |
| PERF-07 | **P1** | 同期/IndexedDB | 受信イベントを検証後に**安全に**バッチ適用                      | 実装確認済み              | IndexedDBトランザクション数削減           |
| PERF-08 | **P1** | 同期/Workers   | 送信キューの逐次HTTP POSTを計測、バッチ/集約を検討              | 実装確認済み              | Workersリクエスト・RTT削減                |
| PERF-09 | **P1** | IndexedDB      | `LocalStore.save()`の履歴件数カウント・書き込みを改善           | 実装確認済み              | メモ保存遅延削減                          |
| PERF-10 | **P1** | CRDT/WS        | Yjs更新の生成・保存・暗号化・送信頻度を最適化                   | 要計測                    | 入力遅延・メッセージ数削減                |
| PERF-11 | **P1** | D1             | `sessions`のセッション一覧/失効処理に適した複合インデックス検証 | 実装確認済み              | 認証・無効化・broadcast効率               |
| PERF-12 | **P1** | D1             | `push()`の複数回DBアクセス・重複検証を測定して統合              | 実装確認済み              | 1保存あたりD1操作数削減                   |
| PERF-13 | **P1** | DO             | 不要なWS ping/イベント・再接続ループとHibernation阻害を確認     | Hibernation利用は確認済み | DO duration・通信削減                     |
| PERF-14 | **P1** | フロント       | BlockNoteの遅延読み込みと初期バンドル分割                       | 依存関係確認済み          | 初回表示・操作可能時間改善                |
| PERF-15 | **P2** | React          | Zustand購読範囲・不要なエディタ再生成・一覧の仮想化             | 要計測                    | 再描画・メモリ削減                        |
| PERF-16 | **P2** | E2EE           | アイテム復号の並列数制御・表示優先・短命メモリキャッシュ        | 処理実装確認済み          | 大量データ表示時間短縮                    |
| PERF-17 | **P2** | D1             | 履歴・期限切れデータの保持/削除方針、補助インデックス           | 一部実装確認済み          | ストレージ・長期運用改善                  |
| PERF-18 | **P2** | HTTP/PWA       | 画面遷移・重複fetch・静的アセットのキャッシュ/圧縮確認          | 要計測                    | 転送量・画面遷移改善                      |
| PERF-19 | **P2** | Workers        | Rate Limiter呼出・CPU・サブリクエスト数のプロファイル           | 実装確認済み              | CPU・内部サービス呼出削減                 |
| PERF-20 | **P3** | データモデル   | ワークスペース単位の同期イベント参照の再設計                    | 要設計                    | 大規模共有同期の効率                      |

---

## 2. P0：最初に着手するタスク

### PERF-01 計測・再現環境を用意する

**調査対象:** `apps/api/src/*`、`packages/db/src/*`、`packages/sync/src/index.ts`、`packages/storage/src/index.ts`、`apps/web/src/*`。

**取得するメトリクス**

1. **ユーザー操作別:** 初回起動、アンロック、メモ一覧、1メモオープン、1メモ保存、連続入力、初回1,000件同期、差分100件同期、2端末同時編集、オフライン復帰、WS再接続。
2. **Workers:** 外部HTTPリクエスト数、サブリクエスト数、CPU時間、レスポンスp50/p95/p99、エラー率。
3. **D1:** クエリ数、SQL別実行時間、`rows_read`、`rows_written`、ページあたり取得件数、`EXPLAIN QUERY PLAN`、インデックス使用状況。
4. **DO/WS:** DOへの`fetch()`回数、WebSocket接続数、受信/送信メッセージ数、配信先数、再接続回数、アイドル時の稼働時間。
5. **クライアント:** IndexedDB transaction数/時間、暗号処理時間、Yjs updateバイト数、Long Task、React Profiler commit時間、JSロードサイズ。
6. **費用:** 無操作時・1保存時・1セッション時・1日アクティブユーザーあたりのWorkers/DO/D1/R2相当利用量。

**計測ケース:** アイテム数 10 / 1,000 / 10,000、履歴 1 / 100 / 1,000、1 / 3 / 10端末相当、通常通信/高遅延/一時切断。これらは**テスト用シナリオ**であり実利用量の推定ではない。

**注意:** 機密メモ本文、鍵、暗号化前データ、秘密トークンをログ・トレースへ出さない。イベント名、件数、所要時間、バイト数、匿名化した相関IDを計測する。計測そのものの負荷も確認する。

**完了条件:** ベースラインがCIまたは再現手順付きローカル負荷試験で取得可能。各タスクについて変更前後の同一条件比較が可能。

### PERF-02 D1 `sync_events`のクエリ/インデックス最適化

**確認済みの構造:** `packages/db/src/schema.ts` に既に `events_user_cursor` = `(user_id, cursor)` が存在する。`sync_events.mutation_id` にはUNIQUEインデックスがある。`cursor` は主キー。

`packages/db/src/index.ts` の `pull()` は、`sync_events.user_id`、`cursor > ?`、`item_id IN (items JOIN vaults ...)` を組み合わせ、`cursor ASC` に並べる。通常、(1) `MAX(cursor)`、(2) 最大101件の`length(ciphertext)`、(3)イベント本体の最大100件取得、という**複数SQL**を実行する。

**検証順:**

1. 実際に生成されるSQLで `EXPLAIN QUERY PLAN` を確認し、`events_user_cursor` の利用、サブクエリのインデックス利用、一時B-tree/フルスキャンを評価。
2. ユーザーごとのイベント数・共有ワークスペース数を増やして、`rows_read`とp95を比較。
3. 既存 `(user_id, cursor)` のままSQLのJOIN/`EXISTS`/カーソル制約を整理して改善できるかを先に試す。
4. **追加候補（無条件採用ではない）:** `sync_events(item_id, cursor)`。アイテム起点で絞るプランが選ばれる場合にだけ有効か検証。
5. **大きな設計変更候補（P3）:** イベントに`vault_id`を保持して `(user_id, vault_id, cursor)` などを使う。イベント挿入トリガー、既存データ移行、アクセス権・削除・カーソルの意味まで再設計が必要。

**避けること:** 既存の`events_user_cursor`と重複するインデックス追加、フルスキャンの確認なしの思いつきDDL、ワークスペースの認可スコープ変更、カーソル巻き戻し検出の劣化。

**完了条件:** `EXPLAIN`・`rows_read`で改善が確認でき、個人/共有/大量イベントの同期結果とカーソル検証が一致。

### PERF-03 `workspace_members`の逆方向インデックス検証

**既存:** `workspace_members`にUNIQUE `(workspace_id, user_id)` がある。

**実装上の照会:**

- `D1VaultRepository.listWorkspaces(userId)` は `WHERE workspace_members.user_id = ?` で一覧を取得する。
- `approvedWorkspaceSessions(workspaceId)` はセッションとメンバーをJOINし、workspace/userの組で照合する。

**候補:** `workspace_members(user_id, workspace_id)`。既存インデックスとは**列順が逆**。ユーザー起点の一覧処理を効率化する可能性がある。

Drizzleのスキーマ候補（**まずEXPLAINで検証**）:

```ts
// packages/db/src/schema.ts の workspaceMembers 定義内
(t) => [
  uniqueIndex("workspace_members_user").on(t.workspaceId, t.userId),
  index("workspace_members_by_user_workspace").on(t.userId, t.workspaceId),
];
```

**完了条件:** `listWorkspaces` の実測クエリプラン改善。INSERT/DELETE時の追加インデックス書込コストも比較。

### PERF-04 WebSocket認証・通知時のD1アクセスを最適化

**確認:** `apps/api/src/page-room.ts` の `acceptMessage()` は各WSメッセージで `authorized()` によるD1照会を実行。`broadcast()` は通知ごとに `approvedSessions()` または `approvedWorkspaceSessions()` で有効セッション一覧を再取得。

**対策候補（安全性の高い順）:**

1. メッセージ種別ごとにDB必要性を切り分け、`ping`などにも認証照会が必要な理由・頻度を測定。
2. 同一処理内で取得済みの権限情報を再利用し、`authorizeMutation()` と `pushPage()`、`broadcast()` の重複照会を減らす。
3. 通知のバッチ化により `approvedSessions()` の取得回数を減らす。
4. 短命キャッシュを使う場合は**権限変更の即時失効通知/無効化、TTL、fail-closed、再起動時挙動**を具体的に設計。キャッシュが新たな権限バイパスにならないことをテスト。

**重要:** 端末のrevoke、ログアウト、共有メンバー削除、セッション期限切れ、Turnstile期限、権限変更は正しく反映する。**認証DBアクセスを単純にスキップする最適化は採用しない。**

**完了条件:** 1WSメッセージ/1通知あたりD1呼出数が減り、失効後のメッセージ拒否・送信停止のセキュリティテストを通過。

### PERF-05 HTTP同期からDOへの通知を集約

**確認:** `apps/api/src/sync-routes.ts` のPOST `/api/sync` は `pushPage()` が成功すると該当ページのDOへ `.fetch(POST)`。これにより保存1件につき原則1回のDO呼出が発生する構造。

**候補:**

- 同一ページの連続更新を短い窓で集約し、**更新後の同期カーソルを知らせる軽量通知**などを比較。
- イベント全文を通知する設計と「更新あり→受信側がpullする」設計で、転送量・D1追加アクセス・通知遅延を比較。後者が必ず安いわけではない。
- バッチ送信時にDOへの通知もバッチ化。ただし一つのページ/保管庫に必要な更新順序とセッション間の配信条件は維持。
- 無受信者時のDO呼出を省く案は、DOの接続数情報を安全・正確に取得できる設計が前提。**未配信時の受信復旧はpullで担保する。**

**完了条件:** 更新100件時のDO呼出回数・WS送信数が減り、別端末の最終収束/中断復旧が同等。

### PERF-06 同期pullのページング/不要リクエスト削減

**確認:** `packages/db/src/index.ts::pull()` のサイズ判定はJSONの大容量読み込みを避ける目的。`packages/sync/src/index.ts::pullChanges()` は `more` の間HTTP取得を繰り返す。

**候補:**

- ページング判定クエリと本文取得を、サイズ上限と一貫性を崩さず統合できるか計測。
- 更新無しでも走るpullがあれば、アプリ復帰/オンライン復帰/WS通知に連動し、タイマーpollingの間隔と重複実行を整理。
- 複数タブや同時トリガーの同期ロックは既存 `navigator.locks` の利用を維持して改善。
- 応答上限（約1MB/100件）の実データ分布を検証。大きなイベントでページあたりの件数が減ることを考慮。

**完了条件:** 同期完了までのHTTP回数、D1クエリ数、バイト数、p95を比較。受信欠落、空ページ、競合、カーソル巻き戻しのテストを通過。

---

## 3. P1：次に着手するタスク

### PERF-07 受信同期イベントのIndexedDBバッチ適用

**確認:** `packages/sync/src/index.ts::applyEvents()` はイベントを逐次 `applySyncEvent()`。`packages/storage/src/index.ts::apply()` はイベントごとにDexieのread-write transactionを作成。

**候補:** 同期ページ内のイベントを検証してから、適切な単位でトランザクション内適用。`bundle`と鍵の検証、quarantine、revisions、conflicts、head、cursorなどの整合性を同一設計内で扱う。

**落とし穴:** `await`の単純な`Promise.all()`置換では順序保証・重複適用・同一アイテム連続更新・トランザクション失敗時の一貫性が壊れうる。暗号検証の非同期処理とIndexedDB transactionのライフサイクルも分離して設計する。

**完了条件:** 100/1,000件でtransaction数と処理時間が改善し、競合/再送/同一ページ複数更新/失敗中断後再開の回帰テストが通る。

### PERF-08 同期pushのバッチ化・送信の集約

**確認:** `packages/sync/src/index.ts::pushQueue()` は `db.queue.toArray()` を走査し、`pushMutation()` → `transport.push()` を順次呼ぶ。HTTPのPOSTは1mutationごと。

**候補:**

- キュー内容の有効な重複集約（同一メモの最新状態を送る意味と履歴要件を確認）。
- サーバーのバッチendpoint、結果をmutationごとにACK/409するプロトコルを検討。
- バッチ内の順序/CAS競合、部分成功、再送冪等性、デバイス失効、rate-limit公平性を規定。
- 大量キュー時の1バッチの件数・バイト上限を設定。

**完了条件:** 100件pushのWorkers HTTP回数・通信RTT・D1処理回数を比較し、ACK消失後再送や部分失敗を復旧できる。

### PERF-09 `LocalStore.save()`の履歴カウント/トランザクション

**確認:** `packages/storage/src/index.ts` に `this.revisions.where("itemId").equals(item.id).count() + 1` があり、保存ごとにitems・revisions・queueを更新。Dexieの現行indexに`revisions: "id, itemId"` がある。

**候補:**

- `count()`のスケールを履歴100/1,000/10,000件で計測。
- `localOrder`用の専用カウンタ/最新値取得、またはDexie複合index `[itemId+localOrder]` を比較。
- キュー削除/追加とアイテム更新をまとめた現行transactionの整合性を保持。
- IndexedDBスキーマを変える場合は **Dexie version upgrade と既存行の移行**をセットにする。

**完了条件:** 保存時間p95が改善、ローカル順序の単調性・同期応答中の上書き防止・復旧を検証。

### PERF-10 Yjs・CRDTの更新頻度、履歴、WebSocket通信量

**確認:** `apps/web/package.json` に `yjs`、`y-prosemirror`、`@blocknote/*`。具体的なエディタのupdate処理経路は**未確認**。

**調査:** 1キー入力が Yjs update → E2EE → IndexedDB → WS/HTTP に何回伝播するか。Docを開くたびに再構築していないか。updateバイト数・snapshotサイズ・GC/merge戦略・WebSocket送信キューの上限を計測。

**候補:** 更新頻度の調整、アイドル/明示操作/ページ離脱時の確定保存、Yjs update統合、必要に応じて圧縮やsnapshot/履歴整理、バックプレッシャー。リアルタイム協調編集の要求遅延とオフライン耐久性に応じて選ぶ。

**完了条件:** 入力体感、送信回数、保存耐久性、再接続時の収束、同時編集・暗号化データ整合性を比較。

### PERF-11 `sessions`複合インデックスの検証

**既存:** `sessions_user` = `(user_id)`、`sessions.id` PK、`devices_user` = `(user_id)`。`sessions`は `approvedSessions`、`listSessions`、`removeSessions`、`changeDevice` の失効処理でも使用。

**候補（EXPLAIN確認後）:**

| 候補                            | 対象パターン                                          | 備考                                     |
| ------------------------------- | ----------------------------------------------------- | ---------------------------------------- |
| `sessions(user_id, expires_at)` | `WHERE user_id = ? AND expires_at > ?`                | `sessions_user`との重複/置換可能性を評価 |
| `sessions(device_id, user_id)`  | revoke時 `DELETE WHERE device_id = ? AND user_id = ?` | session数/デバイス数次第                 |
| `sessions(expires_at)`          | 期限切れ一括削除                                      | 削除頻度と書き込みコストを比較、P2でも可 |

**Drizzle候補:**

```ts
(t) => [
  index("sessions_user").on(t.userId), // 既存。複合索引採用時は重複を比較する
  index("sessions_user_expires").on(t.userId, t.expiresAt),
  index("sessions_device_user").on(t.deviceId, t.userId),
];
```

**完了条件:** DB rows read/書込み件数/p95を総合比較。重複インデックスは整理しマイグレーションする。

### PERF-12 D1のpush経路のDB往復削減

**確認:** `packages/db/src/index.ts::D1ItemRepository.push()` は冪等性用の `event()` → CASを伴うINSERT/UPDATE → `event()` 再取得を実施。場合によって `readConflict()` で複数SELECT/認証確認。

**候補:**

- 成功/再送/競合それぞれについてD1クエリと行数を計測。
- SQLiteの`RETURNING`、適切な`batch()`、SQL統合の可否を検討。ただし**現在のtriggerで履歴とイベントを原子的に記録する設計**を維持。
- D1でのmutation冪等性、`mutation_id`重複、CAS、権限制御を優先し、単純なread省略を行わない。

**完了条件:** 成功/再送/409それぞれのD1操作数が減り、全競合/攻撃系テストに合格。

### PERF-13 DO Hibernation・ping・WebSocket再接続

**確認:** `apps/api/src/page-room.ts` は `ctx.acceptWebSocket()` と `serializeAttachment()`を使う。**WebSocket Hibernation対応の構造は既に存在する**。ここを「未対応」として書き換える必要はない。

**候補:** ping/pongの実間隔、アイドル時DO duration、DO再起動/hibernation復帰、タブ非表示時の接続数、同一ページの多重接続、再接続バックオフを計測。heartbeatを減らす場合、接続死活とデータ再同期の保証を設計する。

**完了条件:** アイドル1時間のWSメッセージ数・DO duration/requestsを比較。接続復旧・再認証動作を維持。

### PERF-14 エディタのルート単位分割

**確認:** `apps/web/package.json` にBlockNote・Yjsがある。現在のbundle内訳やロード経路は未計測。

**候補:** ログイン・一覧画面からエディタ実装を遅延ロードし、不要な依存関係を初期chunkに含めない。`vite build`成果物を解析してルートごとの初期転送・評価時間を測定。

**完了条件:** LCP/INP/TTI相当・JS転送量が改善し、エディタ初回表示の遅れは許容範囲。

---

## 4. P2：効果が出る条件を測って実施

### PERF-15 Reactの再レンダリングと大量メモ表示

**対象:** Zustand selectorの粒度、メモ一覧の仮想スクロール、React Profilerによる更新要因、エディタインスタンス維持、ルートloaderの重複取得、React Compilerの**実際の有効化状態**を確認。

**判断:** `useMemo`/`useCallback`を闇雲に増やすのではなく、実際のcommit時間とCPUプロファイルから改善。

### PERF-16 E2EE・復号の処理順と並列数

**確認:** `packages/crypto/src/index.ts` はアイテムごとに鍵ラップの開封→AES-GCM復号→JSON処理を実施。Argon2id設定は `memory: 65536`、`iterations: 3`、`parallelism: 1`（設定値を速さ目的で弱めない）。

**候補:** 一覧に必要なデータから優先復号、一定数までの並列実行、短命メモリキャッシュ、主スレッドの長時間処理があればWorker分離。鍵の寿命・ロック時破棄・共有権限変更のキャッシュ失効を維持。

### PERF-17 D1の保持/削除と期限系の補助インデックス

**確認:** `removeExpiredAuthData()` が `auth_challenges.expires_at`、`sessions.expires_at`、`workspace_invitations.expires_at` を基に一括DELETEしている。各テーブルの主キーと既存索引は `schema.ts` 参照。

**候補:**

- 上記3列の単独索引を `EXPLAIN` と削除頻度・テーブルサイズで評価。
- `item_revisions(item_id, version)`：履歴取得のWHERE/ORDER BYが対応する場合だけ検討。既存 `revisions_item` の置換/重複を評価。
- `items(vault_id, updated_at)`：一覧がその条件で並べる場合だけ検討（既存 `items_vault` あり）。
- `sync_events`/リビジョン履歴の保持期間・アーカイブは**オフライン端末の復帰、カーソル、履歴検証、E2EE整合性を解決してから**着手。

### PERF-18 HTTP、PWA、静的アセット

**候補:** 画像/JS/CSS/fontのキャッシュヘッダとハッシュファイル、Brotli、転送サイズ、重複fetch、TanStack Routerのprefetch、オフライン画面の静的アセット利用を調査。`apps/api/src/index.ts` のAPI `Cache-Control: no-store` は個人情報・認証保護の理由があるため、公開静的アセットと分けて評価。

### PERF-19 Workersのrate limiter/CPU/サブリクエスト

**確認:** `apps/api/src/index.ts` ではAPI前処理で `RATE_LIMITER.limit()` を呼び、認証関連では `AUTH_LIMITER` も呼ぶ。`page-room.ts` のWSメッセージ処理にもrate limiter呼出がある。

**候補:** 呼び出し数、失敗率、レイテンシとCPU時間を可視化。信頼境界を越えてrate-limitを省略せず、キー粒度や過剰な重複照会を調整する。Workersへの**外部リクエスト**、内部のD1/DO/R2等への**サブリクエスト**、DO自身への課金対象要求は混同せず別々に計測する。

---

## 5. P3：規模拡大時の設計変更

### PERF-20 ワークスペース同期のスコープ/イベント保存形式

`sync_events`は現状 `user_id`、`item_id`、`cursor`を主な参照に利用し、vaultスコープは `items JOIN vaults` による判定を含む。大規模利用時は、**認可されたスコープごとに効率的なイベント参照**が可能なデータモデルを比較する。

候補: イベント内の`vault_id`保持、スコープ別カーソル、イベント索引/ストレージの再整理。変更時は、既存カーソル互換性・読み取り認可・メンバー削除・キー更新・途中移行・古い端末の復帰を統合テストする。

---

## 6. D1インデックス監査（既存と追加候補を区別）

| テーブル                | **確認した既存索引**                                                    | 追加/置換候補                                                 | 優先   | 採用条件                          |
| ----------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------- | ------ | --------------------------------- |
| `sync_events`           | PK `cursor`、UNIQUE `mutation_id`、`events_user_cursor(user_id,cursor)` | `(item_id,cursor)`、P3で`vault_id`を含む索引                  | P0/P3  | 既存索引ではrows readが多いと判明 |
| `workspace_members`     | UNIQUE `(workspace_id,user_id)`                                         | `(user_id,workspace_id)`                                      | **P0** | userId起点の一覧がボトルネック    |
| `sessions`              | PK `id`、`sessions_user(user_id)`                                       | `(user_id,expires_at)`、`(device_id,user_id)`、`(expires_at)` | P1/P2  | 一覧・revoke・期限削除の実測      |
| `devices`               | PK `id`、UNIQUE `token_hash`、`devices_user(user_id)`                   | `(user_id,status)`                                            | P2     | 承認済み検索で追加効果あり        |
| `items`                 | PK `id`、UNIQUE `revision_id`、`items_vault(vault_id)`                  | `(vault_id,updated_at)`など                                   | P2     | 実際のORDER BY/フィルタが一致     |
| `item_revisions`        | PK `id`、`revisions_item(item_id)`                                      | `(item_id,version)`                                           | P2     | 履歴取得で順序索引が有効          |
| `auth_challenges`       | PK `id`                                                                 | `(expires_at)`                                                | P2     | 期限削除時のスキャンが大きい      |
| `workspace_invitations` | PK `id`                                                                 | `(expires_at)`                                                | P2     | 期限削除時のスキャンが大きい      |
| `vaults`                | PK `id`、`vaults_user_kind(user_id,kind)`                               | 状況次第で条件付き索引                                        | P3     | 既存索引で不足すると確認          |
| `vault_keys`            | PK `id`、UNIQUE `(vault_id,key_version)`                                | 原則追加不要                                                  | —      | 実クエリで例外を確認              |
| `passkeys`              | PK `id`                                                                 | 原則追加不要                                                  | —      | 実クエリで例外を確認              |
| `attachments`           | PK `id`                                                                 | `(vault_id)`等                                                | P2     | vaultId起点の走査が実在           |

**索引追加の原則:** D1/SQLiteの複合インデックスは**左端列**が重要。`WHERE`だけでなくJOIN/ORDER BYの組合せ、テーブル規模、実行計画を確認する。索引はreadsを減らしうる一方、**writes・ディスク使用量・マイグレーションコストを増やす**。

### 実行計画の調査例（SQLite/D1）

```sql
-- 既存インデックスの一覧
SELECT name, tbl_name, sql
FROM sqlite_schema
WHERE type = 'index'
ORDER BY tbl_name, name;

-- 実際の同期SQLに置き換えて調べること（概略）
EXPLAIN QUERY PLAN
SELECT cursor, mutation_id, item_id, version, ciphertext
FROM sync_events
WHERE user_id = 'sample-user'
  AND cursor > 1000
ORDER BY cursor ASC
LIMIT 100;

-- ユーザー起点のワークスペース検索
EXPLAIN QUERY PLAN
SELECT workspace_id
FROM workspace_members
WHERE user_id = 'sample-user';
```

> 上記のSQLは**分析用の簡略例**。実装のJOIN/認可サブクエリを含む本物のSQLでも必ず `EXPLAIN QUERY PLAN` を実施。D1の計測はローカルのSQLiteだけでなくCloudflare環境でも行う。索引案はDrizzleスキーマとマイグレーションで管理する。

---

## 7. 性能試験・完了判定（必須）

| シナリオ                  | 計測値                                    | 安全性/機能の確認                        |
| ------------------------- | ----------------------------------------- | ---------------------------------------- |
| 1メモ保存                 | HTTP回数、DO呼出、D1クエリ数、保存p95     | データ消失・重複なし、保存直後に離脱可   |
| 100件オフライン編集→復帰  | push数、ACK数、復帰時間                   | 部分失敗・再送・競合の正確性             |
| 1,000件初回同期           | pullページ数、D1 rows read、IndexedDB時間 | 受信漏れ・cursor整合性                   |
| 2端末同時編集             | 配信遅延p95、WSメッセージ数               | CRDT収束、暗号整合性                     |
| 共有メンバー削除          | 認証D1クエリ数                            | 失効済み端末に通知・読取・更新を許さない |
| WebSocketの切断・再接続   | 再接続回数、復旧時間                      | 更新欠落と二重適用なし                   |
| アイドル1時間             | WS ping数、DO requests/duration           | 復帰後に正常同期                         |
| 大量メモ一覧/エディタ操作 | 読込JS、React commit、INP相当             | オフライン・低速端末動作                 |
| 長期履歴（1/100/1,000）   | rows read、IndexedDB保存p95、DB容量       | revision順序、ロールバック検知           |

**ゲート（目標値は実測後に設定）:**

- パフォーマンス指標は変更前より改善し、悪化した指標があれば根拠を記録する。
- セキュリティ・データ整合性の保証は全件維持。特にE2EE/Passkey/認可/競合解決/履歴検証/オフライン復帰は必須。
- 同じデータセット・端末・ネットワーク条件で比較する。p50だけでなくp95、D1 rows read/written、WS/DO呼出数、CPU・メモリも確認する。
- 失敗時に旧方式へ戻せるよう、通信プロトコル変更はバージョニング/段階移行/ロールバック手順を用意する。

## 8. Codex向け実行手順

1. 最新mainを読み直して、**この文書に記載した旧時点の確認事項との差分**を特定する。
2. `PERF-01` のベンチマークと最小限の匿名化計測を用意。変更前の基準値を記録。
3. P0 → P1 → P2の順に1タスクずつ進め、各タスクで実装・テスト・再計測を完結する。
4. インデックスは `schema.ts` とDrizzle migrationで追加/置換。`EXPLAIN QUERY PLAN` とD1 `rows_read` の前後差を添える。
5. バッチ化/キャッシュ/通信変更では、認可失効、冪等性、競合、暗号、オフライン、データ欠落対策をテストで担保する。
6. 目に見える改善がなくコストや複雑性が増える候補は保留し、理由と測定結果を記録する。
7. 最終成果に、実施済みID、変更ファイル、改善前後の数値、残存課題、再現コマンドを記載する。

### Codexへそのまま渡す指示文

```text
VEYLO_PERFORMANCE_OPTIMIZATION.md を実行計画として使用し、現在のリポジトリ全体を読み直してください。

P0 → P1 → P2の順で、実測により効果が高い項目から改善してください。
まずベンチマーク、CloudflareのD1/DO/Workers呼出数・rows read/written・CPU/レイテンシ、IndexedDBやYjsの処理時間を測定する基盤を作成してください。
D1は実際に実行されるSQL、既存インデックス、EXPLAIN QUERY PLAN、Drizzleスキーマとマイグレーションを照合して最適化してください。
同期バッチ化、WebSocket認証照会の削減、DO通知の集約、IndexedDBの書き込み、CRDT更新頻度、E2EE処理、Reactのレンダリング、バンドル最適化を評価してください。
認証・認可・端末失効・E2EE・カーソル整合性・冪等性・オフライン復旧・競合収束の保証を維持するため、関連テストを追加してください。
1項目ごとに測定→変更→回帰テスト→再測定を行い、測定で効果が確認できた項目を採用してください。
結果はタスクIDごとに、変更箇所、改善前後の数値、確認済みの効果、残存課題を報告してください。
```

## 9. 根拠となるコードと公式資料

### 確認した実装（調査時のmain）

- `packages/db/src/schema.ts` — D1テーブル・既存インデックス
- `packages/db/src/index.ts` — D1同期pull/push、イベント索引利用
- `packages/db/src/accounts.ts` — セッション照会・期限削除
- `packages/db/src/vaults.ts` — ワークスペースJOIN・承認済みセッション取得
- `packages/db/src/authorization.ts` — セッション認可SQL
- `apps/api/src/index.ts` — Workers middlewareとrate limiter
- `apps/api/src/page-room.ts` — DO / WebSocket / D1認可・broadcast
- `apps/api/src/sync-routes.ts` — HTTP同期・DO通知
- `packages/sync/src/index.ts` — pushQueue/pullChanges/applyEvents
- `packages/storage/src/index.ts` — Dexie schemaとトランザクション
- `packages/crypto/src/index.ts` — E2EEと鍵導出
- `apps/web/package.json`、`vite.config.ts` — UI/ビルド依存関係

### Cloudflare公式ドキュメント

- [D1: Use indexes](https://developers.cloudflare.com/d1/best-practices/use-indexes/)
- [D1: Find slow and expensive queries](https://developers.cloudflare.com/d1/observability/find-expensive-queries/)
- [D1: Metrics and analytics](https://developers.cloudflare.com/d1/observability/metrics-analytics/)
- [D1: Pricing](https://developers.cloudflare.com/d1/platform/pricing/)
- [DO: WebSockets and Hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
- [Workers: Limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Workers: Pricing](https://developers.cloudflare.com/workers/platform/pricing/)

**更新ルール:** 実際にタスクを完了したら、IDごとに「測定済み」「実装済み」「保留」を追記し、現在のmainに対する再レビューを行う。
