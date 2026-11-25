# アーキテクチャ

## 実行境界

```mermaid
flowchart LR
  UI[React 19 / Astryx / BlockNote] --> APP[Application: vault.client]
  APP --> CORE[Domain: Item / 階層ルール]
  APP --> CRYPTO[Argon2id / Web Crypto]
  APP --> LOCAL[Dexie: 暗号文 / outbox / 履歴]
  APP --> SYNC[同期制御]
  SYNC --> HTTP[API client / Zod]
  HTTP --> HONO[Hono / 認証 / 端末認可]
  APP --> CRDT[ページごとの Y.Doc / BlockNote XML]
  SYNC --> WS[暗号文の WebSocket]
  WS --> ROOM[PageRoom Durable Object / Hibernation]
  HONO --> ROOM
  ROOM --> REPO
  HONO --> REPO[D1 Repositories]
  REPO --> D1[Drizzle / D1]
  HONO --> R2[R2: 暗号化添付]
  START[TanStack Start: Router / 公開 SSR シェル] --> UI
```

Presentation は `apps/web/src/ui`。フォームと BlockNote のイベントをユースケースへ渡し、鍵や Dexie を直接操作しません。Application は `apps/web/src/application` と `packages/sync`。Domain は `packages/core`。Infrastructure は `crypto`、`storage`、`api-client`、`db`、`auth` です。`shared` はバージョン付き転送形式の検証です。

Web 内では Application の account・attachments・backup・devices・lifecycle・notion-import・observability・pages・sync・workspaces と、UI の account・devices・editor・pages・settings・workspaces・hooks に関連ファイルを配置します。`application/vault.client.ts` は既存の公開窓口、`vault-state`・`vault-core`・`vault-actions` は共通基盤として直下に維持します。UI のアプリ全体の組み立て、共通部品、複数機能にまたがるテストも直下に置きます。

サーバー接続は `VaultAccount` が扱い、ローカル保管庫の解除と鍵の寿命は `VaultLifecycle` が扱います。受信した鍵束は候補として保存し、ブラウザーで既存の暗号文に使えることを確認してから鍵束と版番号を確定します。状態所有・キャッシュ境界・ロック破棄の詳細は [フロントエンド状態所有とキャッシュ境界設計](STATE_OWNERSHIP.md)、同期状態遷移・再接続・競合復旧の単一責務境界は [同期状態遷移と責務設計](SYNC_STATE_MACHINE.md)、認証フローは [認証・保管庫・復旧](AUTHENTICATION.md) を参照してください。

| モジュール                                                                | 所有する責務                                                                      |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `ui/app.client`                                                           | 保管庫の段階に応じた画面の組立て、表示中パネル、初回の復旧キー表示                |
| `ui/hooks/use-app-lifecycle`                                              | React のマウント・アンマウント、ロック通知、テーマの表示                          |
| `application/lifecycle/browser-lifecycle.client`                          | 初期化、自動ロック、定期同期、購読スコープ、ブラウザイベントと後始末              |
| `application/lifecycle/auto-lock.client`                                  | 自動ロック時間の許容値・既定値・非機密設定の保存と変更通知                        |
| `application/app-link.client`                                             | 招待・端末承認リンクの解析と検証                                                  |
| `application/pages/page-search.client`                                    | メモ本文・添付名・タグ・タイトルの検索文字列と一致判定                            |
| `ui/account/gate.client`                                                  | 保管庫作成・解除の入力と表示                                                      |
| `ui/workspaces/workspace.client`                                          | レイアウト、幅変更、モバイル表示、ページ一覧の導出                                |
| `ui/pages/sidebar.client`                                                 | 検索・絞込み、内部のPageTreeが階層開閉・並べ替えを所有                            |
| `ui/editor/document.client`                                               | propsから文書・プロパティを描画するステートレスな表示                             |
| `ui/hooks/use-page-links`                                                 | ハッシュと内部リンク、添付ダウンロードとURLの寿命                                 |
| `ui/settings/settings.client` / `ui/workspaces/workspace-settings.client` | 設定とワークスペース操作。それぞれのフォームが入力を所有                          |
| `ui/panels.client` / `ui/settings/restore.client`                         | ダイアログの切替と、履歴・競合・削除・復元ごとの状態・非同期取得                  |
| `application/account/passkeys.client`                                     | WebAuthn登録・ログイン・再認証、クライアント内のPRF鍵導出                         |
| `application/backup/backup.client`                                        | バックアップ生成・検証・不足レコードの原子的な復元                                |
| `application/notion-import/notion-import-storage.client`                  | 添付参照の置換、検証・暗号化、取込レコードの一括保存                              |
| `application/sync/vault-sync.client`                                      | 同期スケジューリング・合流、`push`/`pull`/`catchUp` 調整、CRDT 自動統合、公開状態 |
| `application/sync/page-socket.client`                                     | WebSocket の再接続・バックオフ・429 抑止・Turnstile/401 検証・HTTP フォールバック |
| `application/sync/vault-stream.client`                                    | 選択購読ストリームの差分適用・欠落追いつき・単調 `navigation-cursor` 管理         |
| `application/observability/error-tracking.client`                         | 本番限定の PostHog 例外分類・許可リスト方式のサニタイズ・レート制限               |
| `packages/sync`                                                           | `withSyncLock` による直列化、outbox 集約・ACK 照合・単調版管理・pull 適用         |

画面間で使う表示部品は `ui/components.client`、パネルの型は `ui/panel` に置き、機能からアプリ本体への逆向きのimportを避けます。Notionの保存モジュールは開始時から読み込める軽量な依存に保ち、CRDTは解除時に読み込まれた同じモジュールを利用します。機能の分割によりオフライン操作に新たなコード取得を要求しません。

ページの通常編集は `updatePage(id, changes)` に変更したフィールドだけを渡し、呼出し時の最新状態へ反映します。新規作成・履歴復元の全体保存は `save` を使います。エディタの遅延保存がタイトルやタグを古い描画値で上書きしないよう、本文の保存も部分更新に統一しています。同期による再読込みは、復号中に追加された書込みの完了を待ち、最新のページ文書から表示状態を作ります。バックアップ・削除もエディタの未保存変更を確定してから進みます。

設定のバックアップ・パスワード変更・鍵ローテーションは、それぞれのフォームが入力を所有し、タブを離れると破棄します。同じ鍵を変更する二つの操作だけは実行状態を共有して重複を防ぎます。`useAsyncAction` は送信中・結果表示・重複送信抑止・画面離脱後の成功表示と完了処理の抑止を担当します。開始済みの操作が失敗した場合は、画面を閉じていても共有エラー通知に届けます。ワークスペースに属するダイアログは切替時に状態を作り直し、保管庫全体の復元画面は復元完了まで維持します。同期件数と接続表示は、それぞれの小さな表示コンポーネントだけでストアを購読します。

初期化では認証なし・ネットワーク断だけをローカル利用として扱い、それ以外の異常は通知します。同期は失敗を呼出し元へ返し、定期処理・WebSocket通知は `syncInBackground` が失敗を受けて再試行表示・必要なエラー通知へ変換します。書込み列の回復用catchは、呼出し元へ返す元のPromiseを置き換えません。ロックは保存失敗で鍵の破棄が妨げられないよう継続します。

TanStack Start がルーティング、HTML シェル、アセットと Worker のサーバーエントリを所有します。`/api/*` を Hono に渡し、認証や同期エンドポイントを重複して Server Functions に実装しません。保管庫ルートは `ssr: false`、画面は `ClientOnly` と lazy import。復号済み Item、VMK、KEK、マスターパスワードを loader / Server Function / router context に入れません。サーバーへ渡す router context は CSP nonce だけです。

`apps/api` は独立した Hono アプリですが、公開時は Web と同じ Worker にバンドルします。別オリジンや別 Worker への転送を追加せず、同一オリジン Cookie・Origin 検証・D1 トランザクションを使います。

## ワークスペース依存境界

本番コードのワークスペース間依存は次の方向を維持する。入口は各 package.json の exports とし、テストと fixture の直接参照は検証のための例外とする。

| 所有元 | 参照先 |
| --- | --- |
| shared / auth | ワークスペース依存なし |
| core / crypto / storage / api-client | shared |
| db | core, shared |
| sync | api-client, shared, storage |
| api | auth, crypto, db, shared |
| Web application / UI | core, crypto, shared, storage, sync, api-client（責務に応じる） |
| Web server | api（同一 Worker のサーバーエントリー） |

Application から UI・routes・router への逆向き依存、ブラウザー層から api・auth・db への直接参照を避ける。UI の端末承認など既存の暗号関連の参照は維持する。静的 import / re-export の主要な境界は Oxlint のパス別 override で検査する。動的 import、間接依存や実際のブラウザーバンドルの境界は別途ビルド・テスト・レビューで確認する。

## 永続化

IndexedDB の `veylo-v1`:

| ストア      | 内容                                                                                 |
| ----------- | ------------------------------------------------------------------------------------ |
| items       | 暗号化アイテムと最後に確認したサーバーバージョン                                     |
| queue       | 暗号化 mutation、baseVersion。未送信の同じアイテムは最新へ集約                       |
| revisions   | 暗号化リビジョン。確認済みの同期バージョンも保持                                     |
| conflicts   | 競合したローカル / リモートの両暗号文                                                |
| attachments | 暗号化ファイルとアップロード状態                                                     |
| meta        | ラップ済み鍵束と資格情報別のラップ、鍵束バージョンと候補、カーソル、接続アカウントID |

ストアにタイトル、本文、タグ、親子関係、マスターパスワード、ファイル名を平文で保存しません。復号後の一覧と検索はメモリ上だけです。書込みはシリアル化し、IndexedDB トランザクションで items・queue・revisions を一緒に更新します。通信に失敗しても outbox は消しません。

本文の450msの保存待ちを含む未保存ページは、同期用outboxとは別に表示します。各編集に連番を付け、古い書込みの完了で新しい未保存編集を消しません。保存失敗は表示から再試行でき、保存前の画面離脱ではブラウザへ警告を要求します。ロックは待機中に追加された書込みまで待ちますが、保存失敗でも鍵・平文を破棄し、保存前の内容を破棄した警告を残します。保存前のブラウザクラッシュやOSの強制終了まで復元する保証はありません。

D1 のテーブル:

| テーブル        | 主な責務                                                    |
| --------------- | ----------------------------------------------------------- |
| users           | アカウントID、ラップ済み鍵束、その CAS バージョン           |
| passkeys        | credential ID / 公開鍵 / counter / transport                |
| sessions        | セッショントークンのハッシュ、有効期限、再認証日時、端末ID  |
| devices         | 端末トークンのハッシュ、承認 / 失効状態、表示名             |
| vaults          | 所有者、notes、暗号 / 鍵バージョン、更新日時、削除状態      |
| vault_keys      | 各世代の KEK / 復旧鍵でラップした VMK                       |
| sync_events     | 各版の暗号文、ページ版、同期カーソル、mutation ID、一覧変更 |
| auth_challenges | 目的・ユーザー / セッションに束縛した使い捨て challenge     |
| attachments     | R2 オブジェクトの不透明なIDと所有者                         |

`D1ItemRepository` は `core/ItemRepository` を実装します。`D1AccountRepository` がユーザー、認証、端末、鍵束とファイルメタデータの永続化を所有し、Hono は SQL / Drizzle を直接利用しません。移行時は Repository と SQL / マイグレーションを差し替えます。暗号形式・mutation・cursor・競合の転送形式は D1 型を含みません。Turso / Neon アダプター自体は未実装です。

ページの最新状態、履歴、同期イベントは、追記専用の `sync_events` の同じ行を参照します。ページ ID と版の索引で最新行を探し、セッション・保管庫・鍵世代の認可と CAS を単一の `INSERT … SELECT … RETURNING` で確定します。保管庫別の差分取得には `(user_id, workspace_id, cursor)` を使い、一覧変更はその部分索引を参照します。`cursor` は全保管庫共通の SQLite rowid です。確定済み行を保持するため、次のカーソルは単調に増えます。鍵束 CAS と鍵行の投影は SQLite トリガーで確定します。

## 同期プロトコル v1

1. 編集を Item Key で暗号化。新しい `revisionId` を mutation ID として保存します。サーバー更新日時に依存せず UUID で識別します。
2. キューの `baseVersion` と暗号文を閲覧中の保管庫の WebSocket、接続できない場合や別の保管庫の outbox は POST `/api/sync` で送信。両経路で同じ所有者・Vault・鍵バージョン検証と D1 CAS を実行します。新規は `baseVersion = 0`。
3. 1 版につき 1 行を確定。再送では現在の書込権限と鍵世代を確認し、同じ mutation ID と暗号文に元のイベントを返します。異なる暗号文で同じ ID を使った書込みは拒否します。
4. D1 の確定後、選択購読 WS は ID・version・cursor を返します。端末は送信中の変更と照合して成功した mutation だけを削除します。HTTP と旧 WS の ACK は暗号文も返します。送信中に次の編集が入った場合は、それを保持して新しい baseVersion を反映します。
5. 409 は両方の暗号文を保持し、共通の CRDT 履歴があれば解除中のブラウザで Yjs を統合して再暗号化・再送します。共通履歴のない旧形式だけ従来の「この端末」「別の端末」「両方」の選択を使います。
6. GET `/api/sync?cursor=N` は最大100イベントと次のカーソルを返します。古い履歴を引いても新しいローカル状態を巻き戻しません。削除は認証された tombstone として同様に流れます。
7. カーソルの逆行・停止、確認済み revision のバージョン変更、同じ鍵束バージョンでの内容変更を拒否します。サーバー側も、自分の最新イベントより先のカーソルを拒否します。

手動の競合解決はエディタの変更と先行する書込みを待ち、最新のローカル行を採用します。リモートの認証・CRDT検証と代替暗号文の生成を終えてから、items・queue・conflicts・revisionsを一つのIndexedDBトランザクションで確定します。途中の保存失敗では元の競合とoutboxを保持します。個人同期のカーソルは旧保管庫を含む既知の個人Vault間で共有し、共有ワークスペースのカーソルと受信範囲は個別に制限します。

同じブラウザの同期は Web Locks で直列化します。解除中の編集タブも一つに制限して、古いタブによるローカル編集の上書きを防ぎます。鍵ローテーション中は編集を閉じたまま排他制御を保持します。各 API 呼出しは同じ mutation ID を再利用します。ネットワークの順序、クライアント時計、サーバーが機密データを読めることを前提にしません。

同じタブの `syncNow` 呼出しは実行中の Promise を共有し、その間に要求された追加同期まで完了してから解決します。失敗は呼出し元にも伝わるため、設定画面が同期完了前や失敗時に成功を表示しません。定期同期・WebSocket通知からの実行は再試行状態を表示して終了し、ネットワーク障害による未処理の Promise 拒否を残しません。初期化の同時呼出しもまとめ、解除済みの保管庫を再マウントでロックしません。

`PAGES` は個人領域を `personal:<userId>`、共有領域を `workspace:<workspaceId>` で分離します。`/api/sync/socket?notify=selective` は保管庫ごとに単一接続を使い、Hibernation attachment に接続情報・購読ページ・選択連番を保持します。本文を保存する WS は購読先に関係なく outbox の変更を送れます。本文の受信先は、そのページを現在購読している認可済み端末です。

一覧用のタイトル・アイコン・タグ・階層・順序などは別の AES-GCM envelope にまとめ、本文だけの変更では再利用します。D1 はページ版の追記時に一覧用暗号文、削除状態、鍵世代を前版と比較し、一覧の変更を記録します。一覧変更は全購読端末に配信し、該当ページを表示していない端末には一覧用 envelope を返します。一覧は直前の一覧カーソル、本文はページの CAS version で欠落を検出します。購読変更は D1 の差分取得前に確定します。その後の変更は履歴または WS に入り、重複を端末で除去します。保管庫名・共有権限の変更は、保存後に対象の接続へ認可済みの暗号化一覧を再配信します。

キャッシュ済み本文は即座に表示します。未取得ページは一覧情報を表示し、本文の検証・保存後にエディタを開きます。差分は最大100件と約1 MBのバッチで取得します。再接続・画面復帰・60秒の照合では一覧と選択ページの末尾、鍵束とワークスペース一覧の指紋を比較します。切断中や初回接続が遅い場合は HTTP にフォールバックします。旧ページ／旧 Workspace WS と旧履歴を互換用に維持します。互換形式のイベントは本文と一覧が一体の暗号文です。

本文の自動保存は最初の入力から450 msの間に変更をまとめ、ページ移動・非表示・手動同期で先に確定できます。暗号化後に IndexedDB の outbox へ保存し、ACK を失った場合も同じ mutation ID を再送します。計測手順と集計は [PERFORMANCE_BASELINE.md](PERFORMANCE_BASELINE.md#選択購読の同期最適化履歴) を参照してください。

復号した Item 内の任意フィールド `crdt: {v:2, base, state}` に Yjs V2 状態を deflate 圧縮＋base64url で保持します（旧 `v:1` および非圧縮ペイロードとの相互読込み・マージ互換を維持）。`base` は新規ページID、旧ページでは移行元リビジョンIDです。旧データの初期操作とブロックIDを決定的にし、二端末で移行しても本文が二重化しないようにします。`prepareBody` では `Y.Map("page")` 上の重複 `blocks` を削除し、本文は BlockNote の `Y.XmlFragment`、メタデータは `Y.Map` で変更した欄だけを書き込みます。アイテム暗号化前には 256 bytes 以上の JSON 平文へ透過的な bounded deflate（`[0x00, 0x01]` フレーミング・復号後 4 MiB 上限検証）を適用し、暗号 envelope・外側の同期・D1/DO スキーマ・バックアップ互換性バージョンは変更しません（方式選定の根拠は [CRDT 同期戦略 ADR](ADR_CRDT_SYNC_STRATEGY.md) を参照）。本文の遠隔変更はエディタに直接適用し、ブロック全体の置換による編集の上書きを防ぎます。削除済みフラグはオフライン編集で解除しません。

独立したページのparentIdに対する同時移動は、Yjsだけでは木構造を保証しません。復号後のアプリ用一覧では、循環中の最小IDのページと、存在しない親を参照するページをルートへ投影します。同じページ集合なら到着順に依存せず同じ木になり、ページの表示・編集を維持します。暗号化された元のparentIdとCRDT履歴は破棄しません。サーバー・D1は平文の親子関係を読めないため、この不変条件をDB制約で検証することはしません。

## 添付と PWA

ファイルごとに新しい256bit鍵を生成し、VMKでラップします。暗号文だけを IndexedDB と R2 に保存し、添付ID・Vault ID・鍵バージョン・用途を AAD に含めます。ファイル名と参照はメモの暗号化ブロック内です。R2 は `userId/attachmentId` の名前空間と条件付き書込みでアクセス / 上書きを制限します。表示時はメモリ内の Blob URL に変換し、エディタ破棄で revoke。HTML / SVG を自動的に実行する表示は行いません。

ビルド時にコンテンツハッシュ付きアセット一覧と `sw.js` を生成します。Service Worker がキャッシュするのは公開 HTML シェルとアセットだけです。`/api` は処理せず、復号済みデータも保存しません。公開静的ファイルに限定して `ignoreVary` を使い、モジュールリクエストの Origin によるオフラインのキャッシュ不一致を防ぎます。更新は既存タブを強制リロードせず、通常の Service Worker 更新ライフサイクルに従います。

## Notionインポート

`ui/settings/notion-import.client` はファイルの選択・プレビュー・実行を扱い、画面を開いたときだけ遅延ロードします。`application/notion-import/notion-import.client` はブラウザ内でfflateによる制限付きZIP展開、BlockNoteの標準Markdownパーサーによる変換、CSVの表への変換を行います。フォルダーから親ページを復元し、相対パスとNotionのページIDから内部リンクを解決します。参照されないファイルは別ページに保持します。

`vault.client.importNotion` は既存の書き込み列に参加し、添付の新しい暗号IDをページ内の参照へ反映してから、全ページを検証・暗号化します。IndexedDBのitems / revisions / queue / attachmentsを一つのトランザクションで追加し、失敗時はすべて取り消します。既存アイテムは上書きしません。取り込み中に鍵世代が変わった場合は保存を中止し、ロック後に平文をUIへ戻しません。成功後は通常のoutbox同期を利用します。SSR、Server Functions、インポート専用サーバーAPIは使用しません。

ページリンクは`#page=<UUID>`へ変換し、クリック時にエディタ内で移動します。添付リンクは`#file=<UUID>`へ変換し、クライアントで復号したBlobをダウンロードします。本文の画像には既存の`veylo-file:`参照を使用します。タイトル・元のファイル名・親子関係はメモ本文とともに暗号化されます。

## 性能と運用

エディタは解除後の遅延ロード、450ms の入力集約、暗号文の未送信集約、100件の差分ページングで不要な処理を抑えます。検索インデックスを平文で永続化しません。Argon2id は64MiBを使用するため、低メモリ端末では解除時の動作を実機確認してください。画像は各5MB、アイテム暗号文は約1MB以内（D1 制限への余裕）です。

ローカルのタイトル検索 / outbox 抽出は現在の小規模な個人用保管庫を想定しています。CRDT 履歴は暗号化スナップショットに含むため、長期間の編集でページ上限に近づく場合はページを分けてください。検索ワーカー、分散キュー、全文検索サーバーは追加していません。

## メモ専用化と旧データ互換

現在の Item はメモだけで、サービス名・ユーザー名・管理対象パスワード・URL・専用メモのフィールドと生成機能はありません。新規鍵束は notes Vault 一つです。旧形式の二つの Vault とラップ済み鍵は、メモの復号と既存データのバックアップのために受け付けます。旧パスワード用の暗号文は消去せず、表示・編集・新しい同期要求の対象から外します。サーバーも notes 以外への更新と添付アップロードを拒否します。既存 SQLite の text 列や暗号形式を変更せず、破壊的なマイグレーションは行いません。

サイドバーの `.sidebar-scroll` がブランド・検索・ナビゲーション・ページ一覧・追加操作をまとめてスクロールし、タグと下部の設定・ロック操作を固定します。ページ一覧自体はスクロール領域にしません。上部の `scrollbar-gutter: stable` でスクロールバーの有無による横ずれを防ぎます。タグが多い場合は固定領域内でスクロールします。

幅変更はAstryxの `useResizable` / `ResizeHandle` を利用し、ポインター・キーボード・ドラッグ中断・localStorage保存を既存実装に任せます。幅は200pxから画面幅の45%までとし、編集領域を確保します。モバイルでは既存の260pxのメニューを使用します。

ページの `order` は暗号化Item本文内の有限数で、旧データでは0を既定値にします。親ごとにorderとIDで順序を決め、深さ優先で子ページを親の直後に表示します。欠けた親や循環があってもページを重複・消失させず一覧に残します。通常の並べ替えは隣接順位の間の数値を使って1ページだけ更新し、同順位や精度不足の場合だけ兄弟の順位を振り直します。複数ページの更新も暗号化を終えてから一つのIndexedDBトランザクションで保存します。DBスキーマや同期プロトコルは変更しません。

並べ替えは同じ階層内で行い、子の親IDは変えません。親の変更は既存の「親ページ」欄で行います。展開状態は画面内の状態とし、検索・タグ・お気に入りの絞り込み中は折りたたみを適用しません。内部リンクなどで選択ページが変わると、その祖先を展開します。
