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

Presentation は `apps/web/src/ui`。フォームと BlockNote のイベントをユースケースへ渡し、鍵や Dexie を直接操作しません。Application は `apps/web/src/application/vault.client.ts` と `packages/sync`。Domain は `packages/core`。Infrastructure は `crypto`、`storage`、`api-client`、`db`、`auth` です。`shared` はバージョン付き転送形式の検証です。

TanStack Start がルーティング、HTML シェル、アセットと Worker のサーバーエントリを所有します。`/api/*` を Hono に渡し、認証や同期エンドポイントを重複して Server Functions に実装しません。保管庫ルートは `ssr: false`、画面は `ClientOnly` と lazy import。復号済み Item、VMK、KEK、マスターパスワードを loader / Server Function / router context に入れません。サーバーへ渡す router context は CSP nonce だけです。

`apps/api` は独立した Hono アプリですが、公開時は Web と同じ Worker にバンドルします。別オリジンや別 Worker への転送を追加せず、同一オリジン Cookie・Origin 検証・D1 トランザクションを使います。

## 永続化

IndexedDB の `veylo-v1`:

| ストア      | 内容                                                           |
| ----------- | -------------------------------------------------------------- |
| items       | 暗号化アイテムと最後に確認したサーバーバージョン               |
| queue       | 暗号化 mutation、baseVersion。未送信の同じアイテムは最新へ集約 |
| revisions   | 暗号化リビジョン。確認済みの同期バージョンも保持               |
| conflicts   | 競合したローカル / リモートの両暗号文                          |
| attachments | 暗号化ファイルとアップロード状態                               |
| meta        | ラップ済み鍵束、鍵束バージョン、カーソル、接続アカウントID     |

ストアにタイトル、本文、タグ、親子関係、マスターパスワード、ファイル名を平文で保存しません。復号後の一覧と検索はメモリ上だけです。書込みはシリアル化し、IndexedDB トランザクションで items・queue・revisions を一緒に更新します。通信に失敗しても outbox は消しません。

D1 のテーブル:

| テーブル        | 主な責務                                                      |
| --------------- | ------------------------------------------------------------- |
| users           | アカウントID、ラップ済み鍵束、その CAS バージョン             |
| passkeys        | credential ID / 公開鍵 / counter / transport                  |
| sessions        | セッショントークンのハッシュ、有効期限、再認証日時、端末ID    |
| devices         | 端末トークンのハッシュ、承認 / 失効状態、表示名               |
| vaults          | 所有者、notes、暗号 / 鍵バージョン、更新日時、削除状態        |
| vault_keys      | バージョン別の KEK / 復旧鍵でラップした VMK                   |
| items           | アイテムID、暗号文、バージョン、削除状態、鍵 / 暗号バージョン |
| item_revisions  | 不変の暗号化スナップショット                                  |
| sync_events     | 単調カーソル、冪等な mutation ID、暗号化スナップショット      |
| auth_challenges | 目的・ユーザー / セッションに束縛した使い捨て challenge       |
| attachments     | R2 オブジェクトの不透明なIDと所有者                           |

`D1ItemRepository` は `core/ItemRepository` を実装します。`D1AccountRepository` がユーザー、認証、端末、鍵束とファイルメタデータの永続化を所有し、Hono は SQL / Drizzle を直接利用しません。移行時は Repository と SQL / マイグレーションを差し替えます。暗号形式・mutation・cursor・競合の転送形式は D1 型を含みません。Turso / Neon アダプター自体は未実装です。

SQLite trigger がアイテム更新と履歴 / 同期イベント、鍵束 CAS と鍵行の投影を同じトランザクションで実行します。D1 の対話的 transaction API を仮定しません。PostgreSQL に移行する場合は、この原子性と永続的な冪等性を同等のトランザクションで実現する必要があります。

## 同期プロトコル v1

1. 編集を Item Key で暗号化。新しい `revisionId` を mutation ID として保存します。サーバー更新日時に依存せず UUID で識別します。
2. キューの `baseVersion` と暗号文をページの WebSocket、接続前・ほかのページは POST `/api/sync` で送信。両経路で同じ所有者・Vault・鍵バージョン検証と D1 CAS を実行します。新規は `baseVersion = 0`。
3. 履歴とイベントを原子的に記録。同じ mutation ID の再送は同じイベントを返し、別内容による ID の再利用は拒否します。
4. 成功した mutation だけを削除。送信中に次の編集が入った場合は、それを保持して新しい baseVersion を反映します。
5. 409 は両方の暗号文を保持し、共通の CRDT 履歴があれば解除中のブラウザで Yjs を統合して再暗号化・再送します。共通履歴のない旧形式だけ従来の「この端末」「別の端末」「両方」の選択を使います。
6. GET `/api/sync?cursor=N` は最大100イベントと次のカーソルを返します。古い履歴を引いても新しいローカル状態を巻き戻しません。削除は認証された tombstone として同様に流れます。
7. カーソルの逆行・停止、確認済み revision のバージョン変更、同じ鍵束バージョンでの内容変更を拒否します。サーバー側も、自分の最新イベントより先のカーソルを拒否します。

同じブラウザの同期は Web Locks で直列化します。解除中の編集タブも一つに制限して、古いタブによるローカル編集の上書きを防ぎます。鍵ローテーション中は編集を閉じたまま排他制御を保持します。各 API 呼出しは同じ mutation ID を再利用します。ネットワークの順序、クライアント時計、サーバーが機密データを読めることを前提にしません。

`PAGES` は `userId:pageId` で Durable Object を分離します。開いているページだけ `/api/pages/:id/socket` に接続し、切断時は上限30秒の再接続、接続時は outbox と差分取得を再実行します。HTTP 更新も同じ部屋に通知します。Hibernation の接続 attachment にはセッションのハッシュ・所有者・ページIDだけを保持し、平文や鍵を渡しません。暗号文の永続化と ACK の後にイベントを配信し、受信側は既存の revision / version 検証を通します。

復号した Item 内の任意フィールド `crdt: {v:1, base, state}` に Yjs の状態を base64url で保持します。`base` は新規ページID、旧ページでは移行元リビジョンIDです。旧データの初期操作とブロックIDを決定的にし、二端末で移行しても本文が二重化しないようにします。本文は BlockNote の XML fragment、メタデータは Y.Map で、変更した欄だけを書き込みます。本文の遠隔変更はエディタに直接適用し、ブロック全体の置換による編集の上書きを防ぎます。削除済みフラグはオフライン編集で解除しません。暗号 envelope・外側の同期・バックアップ・DB の互換性バージョンは変更しません。

## 添付と PWA

ファイルごとに新しい256bit鍵を生成し、VMKでラップします。暗号文だけを IndexedDB と R2 に保存し、添付ID・Vault ID・鍵バージョン・用途を AAD に含めます。ファイル名と参照はメモの暗号化ブロック内です。R2 は `userId/attachmentId` の名前空間と条件付き書込みでアクセス / 上書きを制限します。表示時はメモリ内の Blob URL に変換し、エディタ破棄で revoke。HTML / SVG を自動的に実行する表示は行いません。

ビルド時にコンテンツハッシュ付きアセット一覧と `sw.js` を生成します。Service Worker がキャッシュするのは公開 HTML シェルとアセットだけです。`/api` は処理せず、復号済みデータも保存しません。公開静的ファイルに限定して `ignoreVary` を使い、モジュールリクエストの Origin によるオフラインのキャッシュ不一致を防ぎます。更新は既存タブを強制リロードせず、通常の Service Worker 更新ライフサイクルに従います。

## Notionインポート

`ui/notion-import.client` はファイルの選択・プレビュー・実行を扱い、画面を開いたときだけ遅延ロードします。`application/notion-import.client` はブラウザ内でfflateによる制限付きZIP展開、BlockNoteの標準Markdownパーサーによる変換、CSVの表への変換を行います。フォルダーから親ページを復元し、相対パスとNotionのページIDから内部リンクを解決します。参照されないファイルは別ページに保持します。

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
