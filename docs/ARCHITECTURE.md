# アーキテクチャ

Veylo のシステム境界、モジュール責務、永続化設計、同期プロトコル v1、添付・PWA・Notion インポート、および互換性設計の正本です。

- フロントエンド状態所有・キャッシュ境界・ロック破棄: [STATE_OWNERSHIP.md](STATE_OWNERSHIP.md)
- 同期状態遷移・再接続・競合復旧の単一責務境界: [SYNC_STATE_MACHINE.md](SYNC_STATE_MACHINE.md)
- 認証・保管庫・端末承認・復旧フロー: [AUTHENTICATION.md](AUTHENTICATION.md)
- 脅威モデル・暗号形式・鍵ローテーション・信頼境界: [SECURITY.md](SECURITY.md)

## 実行境界とレイヤー構成

### システム全体構成とゼロ知識信頼境界

Veylo はクライアント側で暗号化・復号・CRDT 統合を完結させるゼロ知識構成です。平文のメモ・鍵・検索インデックスは解除中のブラウザメモリのみに存在し、ローカル永続ストア（IndexedDB）および Cloudflare Edge 側（Worker / Durable Object / D1 / R2）には暗号文と非機密メタデータのみを保持します。

```mermaid
flowchart TB
  subgraph CLIENT["クライアント（ブラウザ / 信頼領域・平文はメモリのみ）"]
    direction TB
    subgraph SHELL["公開シェル・PWA 層"]
      START["TanStack Start<br/>公開 SSR シェル / Router<br/>（保管庫ルートは ssr: false）"]
      SW["Service Worker (sw.js)<br/>公開 HTML シェル・静的アセットのみキャッシュ<br/>（/api・復号データは対象外）"]
    end

    subgraph PRES["Presentation 層 (apps/web/src/ui)"]
      UI["React 19 / Ariakit / CSS Modules<br/>TanStack Store"]
      EDITOR["BlockNote エディタ<br/>（解除後に遅延ロード）"]
    end

    subgraph APPL["Application 層 (apps/web/src/application, packages/sync)"]
      VAULT["vault.client（公開窓口）<br/>VaultLifecycle / VaultAccount<br/>Backup / Notion Import"]
      SYNC["VaultSync / VaultStream / PageSocket<br/>Web Locks 排他制御 / 同期直列化"]
    end

    subgraph DOM["Domain・CRDT・Crypto 層"]
      CORE["@veylo/core<br/>Item / 階層・並び順・循環投影ルール"]
      CRDT["Yjs (ページ単位 Y.Doc / Y.XmlFragment)<br/>自己完結スナップショット"]
      CRYPTO["@veylo/crypto (Web Crypto API)<br/>AES-256-GCM + AAD / bounded deflate<br/>Passkey PRF HKDF / VAK・VMK (extractable: false)"]
    end

    subgraph LSTORE["ローカル永続ストア（平文保存なし）"]
      IDB["IndexedDB (Dexie)<br/>veylo-account-&lt;accountId&gt;<br/>暗号文 / outbox / 履歴 / 競合 / 添付 / 鍵束"]
      LS["localStorage<br/>veylo-accounts-v1（非機密レジストリ）<br/>サイドバー幅・自動ロック等の UI 設定"]
    end

    START --> UI
    SW -. 静的アセット配信 .-> START
    UI <--> EDITOR
    UI --> VAULT
    EDITOR --> CRDT
    VAULT --> CORE
    VAULT --> CRDT
    VAULT --> CRYPTO
    VAULT --> SYNC
    VAULT --> IDB
    VAULT --> LS
    SYNC --> CRYPTO
    SYNC --> IDB
  end

  subgraph EXT["外部サービス（クライアント直接通信）"]
    TURNSTILE["Cloudflare Turnstile<br/>（未認証登録・ログイン・匿名 API 保護）"]
    POSTHOG["PostHog<br/>（本番限定・許可リスト方式サニタイズ例外監視）"]
  end

  subgraph EDGE["Cloudflare Edge（非信頼領域・暗号文とメタデータのみ）"]
    direction TB
    subgraph WORKER["単一 Cloudflare Worker (apps/web/src/server.ts)"]
      ENTRY["Worker Entry (fetch / scheduled)<br/>公開シェル配信 + CSP nonce / セキュリティヘッダー<br/>Cron (0 * * * *): 期限切れ認証データ削除"]
      HONO["@veylo/api (Hono)<br/>/api/* 認証・端末認可・鍵束・同期・添付<br/>Rate Limit: 一般 300/分・認証 20/分"]
      ENTRY -- "/api/*" --> HONO
    end

    DO["PageRoom Durable Object (Hibernation)<br/>personal:&lt;userId&gt; / workspace:&lt;workspaceId&gt;<br/>選択購読 WebSocket・セッション再認可"]

    subgraph REPO["Repository 層 (@veylo/db / Drizzle ORM)"]
      ITEM_REPO["D1ItemRepository<br/>単一文 CAS / 差分取得 / 一覧変更検出"]
      ACC_REPO["D1AccountRepository<br/>アカウント・Passkey・端末・鍵束・招待"]
    end

    D1[("Cloudflare D1 (SQLite: veylo-db)<br/>暗号文・同期イベント・鍵束・端末・権限")]
    R2[("Cloudflare R2 (veylo-files)<br/>userId/attachmentId<br/>暗号化添付バイナリ")]

    HONO --> DO
    HONO --> ITEM_REPO
    HONO --> ACC_REPO
    HONO --> R2
    DO --> ITEM_REPO
    DO --> ACC_REPO
    ENTRY -. Cron 掃除 .-> ACC_REPO
    ITEM_REPO --> D1
    ACC_REPO --> D1
  end

  SYNC -- "HTTP JSON (Valibot 検証 / SameSite=Strict Cookie)" --> HONO
  SYNC <-->|"選択購読 WebSocket (暗号文 / 通知)"| DO
  VAULT -- "暗号化添付 PUT/GET" --> HONO
  UI -. チャレンジ検証 .-> TURNSTILE
  VAULT -. 固定コード例外のみ .-> POSTHOG
```

### モノレポ構成とパッケージ依存関係

Bun ワークスペース上の `apps/*` と `packages/*` は一方向の依存関係を保ちます。公開時は `apps/web` が `apps/api` を同一 Worker へバンドルすることで、別オリジン転送を避けつつ同一オリジン Cookie と D1 トランザクションを共有します。

```mermaid
flowchart TD
  subgraph APPS["アプリケーション (apps/)"]
    WEB["@veylo/web<br/>TanStack Start / React 19 / UI / Application<br/>Worker Entry (server.ts)"]
    API["@veylo/api<br/>Hono REST API / PageRoom DO / Cron"]
  end

  subgraph SYNC_LAYER["同期・通信・永続化 (packages/)"]
    PSYNC["@veylo/sync<br/>withSyncLock / outbox 集約 / ACK 照合 / pull 適用"]
    APICLI["@veylo/api-client<br/>型付き HTTP クライアント / リトライ・タイムアウト"]
    STORAGE["@veylo/storage<br/>Dexie (IndexedDB) アカウント別ストア / 移行"]
    DB["@veylo/db<br/>Drizzle スキーマ / D1 Repositories / マイグレーション"]
  end

  subgraph DOMAIN_LAYER["ドメイン・暗号・認証 (packages/)"]
    CORE["@veylo/core<br/>Item / ページ階層・並び順 / Repository 契約"]
    CRYPTO["@veylo/crypto<br/>Web Crypto / VAK・VMK / DeviceKeyGrant / 圧縮"]
    AUTH["@veylo/auth<br/>トークンハッシュ / 認証ヘルパー"]
  end

  subgraph BASE_LAYER["共有基盤 (packages/)"]
    SHARED["@veylo/shared<br/>バージョン付き転送型 / Valibot 実行時検証スキーマ"]
  end

  WEB -- "同一 Worker バンドル" --> API
  WEB --> PSYNC
  WEB --> APICLI
  WEB --> STORAGE
  WEB --> CORE
  WEB --> CRYPTO
  WEB --> SHARED

  API --> AUTH
  API --> CRYPTO
  API --> DB
  API --> SHARED

  PSYNC --> APICLI
  PSYNC --> STORAGE
  PSYNC --> SHARED

  DB --> CORE
  DB --> SHARED

  APICLI --> SHARED
  STORAGE --> SHARED
  CORE --> SHARED
  CRYPTO --> SHARED
```

### レイヤー責務とディレクトリ配置

- **Presentation (`apps/web/src/ui`)**: フォームと BlockNote のイベントをユースケースへ渡します。鍵や Dexie を直接操作しません。機能別サブディレクトリ（`account`・`devices`・`editor`・`pages`・`settings`・`workspaces`・`hooks`）に関連実装を配置し、アプリ全体の組み立て・パネル型（`ui/panel`）・機能横断テストは直下に置き、共通 UI は `ui/primitives` に配置します。機能からアプリ本体への逆向き import を避けます。
- **Application (`apps/web/src/application`, `packages/sync`)**: 機能別サブディレクトリ（`account`・`attachments`・`backup`・`devices`・`lifecycle`・`notion-import`・`observability`・`pages`・`sync`・`workspaces`）にユースケースを配置します。公開窓口の `application/vault.client.ts` と共通基盤の `vault-state`・`vault-core`・`vault-actions` は直下に維持します。
  - サーバー接続とログアウト協調: `VaultAccount`（`vault-account-logout.client`）
  - ローカル保管庫の解除・鍵寿命・ローカルアカウント切り替え: `VaultLifecycle`（`vault-local-accounts.client`）
  - 受信した鍵束は候補（`pendingKeys`）として保存し、ブラウザで既存の暗号文に使えることを確認してから鍵束と版番号を確定します。
- **Domain (`packages/core`)**: アイテムおよびページ階層のドメイン規則を所有します。
- **Infrastructure (`packages/crypto`, `packages/storage`, `packages/api-client`, `packages/db`, `packages/auth`)**: 暗号、IndexedDB、通信、D1 Repository、認証ヘルパーを提供します。
- **Shared (`packages/shared`)**: バージョン付き転送形式と Valibot スキーマ検証を提供します。
- **Web / API バンドル境界**:
  - TanStack Start がルーティング、HTML シェル、静的アセット、Worker のサーバーエントリを所有します。`/api/*` は Hono へ委譲し、認証や同期エンドポイントを Server Functions へ重複実装しません。
  - 保管庫ルートは `ssr: false`、画面は `ClientOnly` と lazy import を使用します。復号済み Item・VAK・VMK・復旧キー・生 PRF 出力を loader / Server Function / router context に含めません（サーバーへ渡す router context は CSP nonce のみ）。
  - `apps/api` は独立した Hono アプリとして開発し、公開時は Web と同一 Worker へバンドルします。別オリジンや別 Worker への転送を追加せず、同一オリジン Cookie・Origin 検証・D1 トランザクションを利用します。

### 主要モジュールの責務

| モジュール                                                                | 所有する責務                                                                              |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `ui/app.client`                                                           | 保管庫の段階に応じた画面組み立て、表示中パネル、初回の復旧キー表示                        |
| `ui/hooks/use-app-lifecycle`                                              | React のマウント・アンマウント、ロック通知、テーマ表示                                    |
| `application/lifecycle/browser-lifecycle.client`                          | 初期化、自動ロック、定期同期、購読スコープ、ブラウザイベントと後始末                      |
| `application/lifecycle/auto-lock.client`                                  | 自動ロック時間の許容値・既定値・非機密設定の保存と変更通知                                |
| `application/app-link.client`                                             | 招待・端末承認リンクの解析と検証                                                          |
| `application/pages/page-search.client`                                    | メモ本文・添付名・タグ・タイトルの検索文字列と一致判定                                    |
| `ui/account/gate.client`                                                  | 保管庫作成・解除の入力と表示                                                              |
| `ui/workspaces/workspace.client`                                          | レイアウト、幅変更、モバイル表示、ページ一覧の導出                                        |
| `ui/pages/sidebar.client`                                                 | 検索・絞り込み（内部の `PageTree` が階層開閉・並べ替えを所有）                            |
| `ui/editor/document.client`                                               | props から文書・プロパティを描画するステートレス表示                                      |
| `ui/hooks/use-page-links`                                                 | ハッシュと内部リンク、添付ダウンロードと Blob URL の寿命管理                              |
| `ui/settings/settings.client` / `ui/workspaces/workspace-settings.client` | 設定とワークスペース操作（各フォームが自身の入力を所有）                                  |
| `ui/panels.client` / `ui/settings/restore.client`                         | ダイアログ切り替えと、履歴・競合・削除・復元ごとの状態・非同期取得                        |
| `application/account/passkeys.client`                                     | WebAuthn 登録・ログイン・再認証、クライアント内の PRF 鍵導出                              |
| `application/backup/backup.client`                                        | バックアップ生成・検証・不足レコードの原子的復元                                          |
| `application/notion-import/notion-import-storage.client`                  | 添付参照の置換、検証・暗号化、取り込みレコードの一括保存                                  |
| `application/sync/vault-sync.client`                                      | 同期スケジューリング・合流、`push` / `pull` / `catchUp` 調整、CRDT 自動統合、公開状態     |
| `application/sync/page-socket.client`                                     | WebSocket の再接続・バックオフ・429 抑止・Turnstile / セッション検証・HTTP フォールバック |
| `application/sync/vault-stream.client`                                    | 選択購読ストリームの差分適用・欠落追いつき・単調 `navigation-cursor` 管理                 |
| `application/observability/error-tracking.client`                         | 本番限定の PostHog 例外分類・許可リスト方式サニタイズ・レート制限                         |
| `packages/sync`                                                           | `withSyncLock` による直列化、outbox 集約・ACK 照合・単調版管理・pull 適用                 |

### 編集・UI フォーム・エラー伝播の不変条件

- **オフラインコード依存**: Notion 保存モジュールは起動時から読み込める軽量な依存に保ち、CRDT は解除時に読み込まれた同一モジュールを利用します。機能分割によってオフライン操作に新たなコード取得を要求しません。
- **部分更新と書き込み直列化**: ページの通常編集は `updatePage(id, changes)` に変更フィールドのみを渡し、呼び出し時の最新状態へ反映します。新規作成・履歴復元の全体保存は `save` を使います。本文保存も部分更新に統一し、遅延保存が古い描画値でタイトルやタグを上書きしないようにします。同期による再読み込みは復号中に追加された書き込みの完了を待ち、最新のページ文書から表示状態を構築します。バックアップ・削除もエディタの未保存変更を確定してから実行します。
- **フォーム所有と非同期操作**: バックアップ・鍵更新の各フォームは入力を独自に所有し、タブ離脱時に破棄します。`useAsyncAction` が送信中・結果表示・重複送信抑止・画面離脱後の成功表示と完了処理の抑止を担い、開始済み操作の失敗は画面を閉じていても共有エラー通知へ届けます。ワークスペース所属ダイアログは切り替え時に状態を作り直し、保管庫全体の復元画面は復元完了まで維持します。同期件数と接続表示はそれぞれ小さな表示コンポーネントのみでストアを購読します。
- **失敗伝播とロック優先**: 初期化では認証なし・ネットワーク断のみローカル利用として扱い、それ以外の異常は通知します。同期失敗は呼び出し元へ返し、定期処理・WebSocket 通知では `syncInBackground` が失敗を受けて再試行表示・必要なエラー通知へ変換します。書き込み列の回復用 `catch` は呼び出し元へ返す元の Promise を置き換えません。ロックは保存失敗で鍵の破棄が妨げられないよう継続します。

### ゼロ知識暗号の鍵階層と保護境界

すべての暗号化・ラップは AES-256-GCM（12-byte IV・128-bit タグ・用途別 AAD 束縛）で行います。鍵ローテーション経路・トラストアンカー・脅威モデルの詳細は [SECURITY.md](SECURITY.md) を参照してください。

```mermaid
flowchart TD
  subgraph UNLOCK["解除・認証起点（クライアント内のみ）"]
    PRF["WebAuthn Passkey PRF (32B)<br/>→ HKDF-SHA-256 で KEK 導出"]
    REC["復旧キー (256-bit base64url)<br/>※2要素復旧時は HKDF で Ed25519 署名鍵も導出"]
    GRANT["承認済み端末からの DeviceKeyGrant<br/>（一時 ECDH + HKDF-SHA-256 + ECDSA 署名）"]
  end

  VAK["VAK（保管庫アクセス鍵 / 256-bit）<br/>accessKeyVersion で世代管理"]

  subgraph VAULT_KEYS["保管庫マスター鍵（extractable: false の CryptoKey）"]
    VMK["個人 notes VMK (32B)<br/>現行世代 + previous 過去世代を保持"]
    WSKEY["共有ワークスペース鍵<br/>現行 + 過去世代の連結配列"]
  end

  subgraph DATA_KEYS["データ暗号鍵・暗号文エンベロープ ({v:1, iv, data} + 用途別 AAD)"]
    ITEMKEY["Item Key（リビジョン毎 32B）"]
    BODY["本文用エンベロープ<br/>CRDT (Yjs V2) + 本文<br/>（256B 以上は bounded deflate [0x00,0x01] / 展開上限 4 MiB）"]
    NAV["一覧用エンベロープ<br/>タイトル・アイコン・タグ・階層・order<br/>（本文のみ変更時は再利用）"]
    ATTKEY["Attachment Key（ファイル毎 256-bit）"]
    ATT["暗号化添付バイナリ<br/>（IndexedDB / R2）"]
    NAME["アカウント表示名暗号文<br/>(users.encrypted_display_name)"]
  end

  PRF -- "KEK で VAK をアンラップ" --> VAK
  REC -- "復旧ラップで VAK / 旧 VMK をアンラップ" --> VAK
  GRANT -- "端末秘密鍵で VAK をアンラップ" --> VAK

  VAK -- "master ラップを解除" --> VMK
  VMK -- "wrapWorkspaceKey / access" --> WSKEY

  VMK -- "Item Key をラップ" --> ITEMKEY
  WSKEY -- "共有ページの Item Key をラップ" --> ITEMKEY
  ITEMKEY --> BODY
  ITEMKEY --> NAV

  VMK -- "Attachment Key をラップ" --> ATTKEY
  WSKEY -- "共有添付の鍵をラップ" --> ATTKEY
  ATTKEY --> ATT

  VMK -- "AAD に userId 束縛" --> NAME
```

## 永続化

### 永続化データモデル全体像

クライアントはアカウント単位で分離された IndexedDB に暗号文と同期キューを保持し、サーバーは D1（13 テーブル）と R2 に暗号文・同期イベント・認証/認可メタデータを保持します。

```mermaid
flowchart LR
  subgraph BROWSER["ブラウザ永続ストア"]
    direction TB
    LS["localStorage<br/>veylo-accounts-v1<br/>（activeAccountId / pendingLogoutAccountId<br/>種別 cloud|local / UI 非機密設定）"]
    subgraph IDB["IndexedDB: veylo-account-&lt;accountId&gt;"]
      IDB_ITEMS["items<br/>暗号化アイテム + 確認済みサーバー版"]
      IDB_QUEUE["queue (outbox)<br/>暗号化 mutation + baseVersion"]
      IDB_REV["revisions<br/>暗号化履歴 + 確認済み同期版"]
      IDB_CONF["conflicts<br/>競合したローカル・リモート両暗号文"]
      IDB_ATT["attachments<br/>暗号化ファイル + uploaded 状態"]
      IDB_META["meta<br/>ラップ済み鍵束 / pendingKeys /<br/>同期カーソル / 接続アカウント ID"]
    end
  end

  subgraph CLOUDFLARE["Cloudflare 永続ストア"]
    direction TB
    subgraph D1_AUTH["D1: 認証・端末・セッション"]
      T_USERS["users<br/>鍵束 / bundleVersion CAS /<br/>accessKeyVersion / recoveryPublicKey"]
      T_PASSKEYS["passkeys<br/>credentialId / 公開鍵 / counter"]
      T_DEVICES["devices<br/>トークンハッシュ / 承認状態 /<br/>ECDSA・ECDH 公開鍵"]
      T_SESSIONS["sessions<br/>トークンハッシュ / 期限 / 再認証日時"]
      T_CHAL["auth_challenges<br/>使い捨て challenge (5分)"]
      T_GRANTS["device_key_grants<br/>署名付き ECDH VAK ラップ"]
    end

    subgraph D1_SYNC["D1: 保管庫・同期イベント・添付"]
      T_VAULTS["vaults<br/>所有者 / notes|workspace / 鍵世代"]
      T_VKEYS["vault_keys<br/>各世代のラップ済み VMK"]
      T_EVENTS["sync_events（追記専用）<br/>暗号文・一覧用暗号文 / ページ版 /<br/>単調 cursor (rowid) / mutationId"]
      T_ATT["attachments<br/>不透明 ID / 所有者 / 鍵世代"]
    end

    subgraph D1_WS["D1: 共有ワークスペース"]
      T_WS["workspaces<br/>所有者 / 暗号化メタデータ / 鍵世代"]
      T_WMEM["workspace_members<br/>権限 viewer|editor / ラップ済み共有鍵"]
      T_WINV["workspace_invitations<br/>招待トークンハッシュ / 期限 / 暗号化鍵"]
    end

    R2[("R2: veylo-files<br/>userId/attachmentId<br/>暗号化添付実体")]
  end

  IDB_QUEUE -- "push (CAS)" --> T_EVENTS
  T_EVENTS -- "pull / WebSocket 配信" --> IDB_ITEMS
  T_EVENTS -. 履歴同期 .-> IDB_REV
  IDB_META <--> T_USERS
  IDB_META <--> T_GRANTS
  IDB_ATT -- "暗号化バイナリ" --> R2
  IDB_ATT -- "メタデータ登録" --> T_ATT
  T_USERS --> T_VAULTS
  T_VAULTS --> T_VKEYS
  T_VAULTS --> T_EVENTS
  T_USERS --> T_PASSKEYS
  T_USERS --> T_DEVICES
  T_DEVICES --> T_SESSIONS
  T_DEVICES --> T_GRANTS
  T_WS --> T_WMEM
  T_WS --> T_WINV
```

### クライアント永続化（IndexedDB / localStorage）

IndexedDB はアカウントおよびローカル専用保管庫ごとに `veylo-account-<accountId>` へ分離します（`packages/storage/src/accounts.ts`, `index.ts`）。`localStorage` には最小限の非機密レジストリ `veylo-accounts-v1`（`activeAccountId`・`pendingLogoutAccountId`・アカウント ID / 種別 `cloud` or `local` / 最終利用時刻）と UI 非機密設定のみを保持します。旧単一ストア `veylo-v1` が残存する場合は、初回起動時に冪等かつクラッシュセーフな `migrateLegacyStore` で対象アカウントのストアへ移行します。

| オブジェクトストア | 内容                                                                                |
| ------------------ | ----------------------------------------------------------------------------------- |
| `items`            | 暗号化アイテムと最後に確認したサーバーバージョン                                    |
| `queue`            | 暗号化 mutation と `baseVersion`（未送信の同一アイテムは最新へ集約）                |
| `revisions`        | 暗号化リビジョン（確認済みの同期バージョンも保持）                                  |
| `conflicts`        | 競合したローカル・リモートの両暗号文                                                |
| `attachments`      | 暗号化ファイルとアップロード状態                                                    |
| `meta`             | ラップ済み鍵束、資格情報別ラップ、鍵束バージョンと候補、カーソル、接続アカウント ID |

- タイトル・本文・タグ・親子関係・復旧キー・生 PRF 出力・ファイル名を平文で永続化しません。復号後の一覧と検索はメモリ上のみです。
- 書き込みは直列化し、IndexedDB トランザクションで `items`・`queue`・`revisions` を原子的に更新します。通信に失敗しても outbox は削除しません。
- 本文の 450ms 自動保存待ちを含む未保存ページは同期用 outbox と区別して表示します。各編集に連番を付与し、古い書き込みの完了で新しい未保存編集を消しません。保存失敗時は表示から再試行でき、保存前の画面離脱時はブラウザへ警告を要求します。ロック時は待機中に追加された書き込みまで待ちますが、保存失敗時も鍵と平文を破棄し、未保存内容を破棄した旨の警告を残します（保存前のブラウザクラッシュや OS 強制終了からの復元は保証しません）。

### サーバー永続化（Cloudflare D1 / R2）

`D1ItemRepository` が `core/ItemRepository` を実装し、`D1AccountRepository` がユーザー・認証・端末・鍵束・ファイルメタデータの永続化を所有します。Hono ルートは SQL / Drizzle を直接呼び出しません。暗号形式・mutation・cursor・競合の転送形式は D1 固有型を含みません（DB 移行時は Repository と SQL / マイグレーションを差し替え可能。Turso / Neon アダプターは未実装）。

| テーブル                | 主な責務                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `users`                 | アカウント ID、ラップ済み鍵束、`bundleVersion` CAS、`accessKeyVersion`、復旧公開鍵     |
| `devices`               | 端末トークンのハッシュ、承認/失効状態、表示名、ECDSA / ECDH 公開鍵、フィンガープリント |
| `passkeys`              | credential ID、公開鍵、counter、transports、表示名、種別、バックアップ状態             |
| `sessions`              | セッショントークンのハッシュ、有効期限、再認証日時、端末 ID、credential ID             |
| `vaults`                | 所有者、`notes` / `workspace` 種別、暗号/鍵バージョン、更新日時、削除状態              |
| `vault_keys`            | 各世代の KEK / 復旧鍵でラップした VMK                                                  |
| `sync_events`           | 各版の暗号文、ページ版、同期カーソル、mutation ID、一覧変更フラグ                      |
| `auth_challenges`       | 目的・ユーザー/セッションに束縛した使い捨て challenge                                  |
| `device_key_grants`     | 承認済み端末ごとの署名付き ECDH 鍵共有（VAK ラップ）                                   |
| `attachments`           | R2 オブジェクトの不透明な ID と所有者・鍵世代                                          |
| `workspaces`            | 共有ワークスペースの所有者・暗号化メタデータ・共有鍵世代                               |
| `workspace_members`     | ワークスペース参加者、権限（`viewer` / `editor`）、ラップ済み共有鍵                    |
| `workspace_invitations` | 招待トークンのハッシュ、有効期限、付与権限、暗号化鍵                                   |

- ページの最新状態・履歴・同期イベントは、追記専用の `sync_events` の同一行を参照します。
- ページ ID と版の索引で最新行を参照し、セッション・保管庫・鍵世代の認可と CAS を単一の `INSERT … SELECT … RETURNING` で確定します。
- 保管庫別の差分取得は `(user_id, workspace_id, cursor)`、一覧変更はその部分索引を使用します。`cursor` は全保管庫共通の SQLite `rowid` であり、確定済み行を保持するため単調増加します。
- 鍵束 CAS と `vaults` / `vault_keys` への投影は SQLite トリガーで確定します。

### 保存と回収の方針

同期イベント、削除を示す tombstone、復号に必要な過去鍵、登録済みの R2 添付は期限を設けず保持します。R2 の即時回収は、登録処理自身が作成して登録されなかったオブジェクトに限ります。事後棚卸しは D1 の登録キーと R2 のキー・サイズを読み取り専用で照合し、未登録候補・登録済みで実体が欠落したもの・追加バイト数を把握します。添付を参照する本文は暗号化されており、過去版・未送信編集・端末バックアップにも参照が残ります。運用の判断基準は [OBSERVABILITY.md](OBSERVABILITY.md#保存容量と接続の予算) を参照してください。

将来的に回収機能を実装する場合は、次の条件を満たす設計と検証が必要です（現時点では未実装）。

- **D1 履歴を圧縮・削除する場合**: 公開済みカーソルを再利用しない採番、範囲外カーソルを明示する応答、一覧と各ページの認証済みスナップショット・削除状態・復号鍵を揃えます。初回同期と古い端末の再同期は全件の検証・永続化後にカーソルを確定し、復帰中のローカル履歴・競合・outbox を保持したまま鍵更新と競合を既存権限で処理します。保持する過去版の範囲と復元方法、ACK 喪失時に同一結果を返す再送記録とその期限超過時の扱いを定義します。
- **未登録 R2 オブジェクトを回収する場合**: 試行ごとの永続的な予約を作成し、期限切れ予約を回収状態へ遷移させてから、そのキーへの後続登録を原子的に拒否します。オブジェクト一致と未登録を検証し、中断後も冪等に再試行します。試行キーは再利用せず、遅延完了した PUT を再棚卸しで検出できる期間は回収状態を保持します。整合する D1 / R2 の復旧点から参照されるオブジェクトも保持します。登録済み添付の回収には履歴・未送信編集・バックアップ復元を含む参照契約が別途必要です（現行の所有者プレフィックス単位の一律期限削除を設定すると登録済み添付も削除されます）。
- **回帰検証条件**: 登録と回収の競合、回収処理後に完了する PUT、中断箇所ごとの再試行、登録済みオブジェクトの保持、古いカーソル・tombstone・鍵更新を伴う復帰、ACK 喪失再送での単一版と outbox 保持を確認します。隔離した D1 / R2 を復元し全対象が復号できることも確認します。

## 同期プロトコル v1

### 編集・選択購読・競合解決シーケンス

編集から暗号化・ローカル確定・WebSocket / HTTP 送信・D1 CAS・他端末配信・競合自動統合までのデータフローです。WebSocket と同期コーディネーターの詳細な状態遷移は [SYNC_STATE_MACHINE.md](SYNC_STATE_MACHINE.md) を参照してください。

```mermaid
sequenceDiagram
  autonumber
  actor User as ユーザー
  participant Web as Web クライアント<br/>(BlockNote / Y.Doc / VaultSync)
  participant IDB as IndexedDB<br/>(items / queue / revisions / conflicts)
  participant Edge as PageRoom DO / Hono API<br/>(選択購読 WebSocket or HTTP)
  participant D1 as Cloudflare D1<br/>(sync_events)
  participant Peer as 他端末<br/>(同一保管庫の購読接続)

  User->>Web: ページ編集（本文 / タイトル / タグ / 階層）
  Note over Web: 本文は 450ms 自動保存で集約<br/>Item Key で暗号化（本文 + 一覧 envelope）
  Web->>IDB: 単一トランザクションで原子保存<br/>(items・queue[mutationId, baseVersion]・revisions)

  Note over Web: Web Locks (withSyncLock) で同一ブラウザ内同期を直列化
  alt 閲覧中保管庫の選択購読 WebSocket が接続済み
    Web->>Edge: WS push (暗号文, baseVersion, mutationId)
  else 未接続 / 別保管庫の outbox
    Web->>Edge: POST /api/sync (暗号文, baseVersion, mutationId)
  end

  Edge->>D1: 単一文 INSERT ... SELECT ... RETURNING<br/>（セッション・承認端末・権限・鍵世代・CAS 検証）

  alt 正常確定 (200 / ACK)
    D1-->>Edge: 確定イベント (version, cursor, 一覧変更フラグ)
    Edge-->>Web: ACK（選択購読 WS は ID・version・cursor）
    Web->>IDB: 送信中 mutationId と照合して outbox 削除<br/>（後続編集は保持し新 baseVersion を反映）
    Edge-->>Peer: 宛先を再認可して選択配信<br/>（該当ページ購読中: 本文+一覧 / 非表示: 一覧変更のみ）
  else 版競合 (409 Conflict)
    D1-->>Edge: 現在の最新リモート暗号文・version
    Edge-->>Web: 409 Conflict + リモート暗号文
    Web->>IDB: ローカル・リモート両暗号文を conflicts へ保持
    alt 共通 CRDT 履歴あり（解除中ブラウザ）
      Note over Web: Yjs で自動統合 → 再暗号化 → 新 baseVersion で再送
      Web->>IDB: 統合結果を items / queue / revisions へ原子保存
    else 共通履歴なしの旧形式
      Web-->>User: 手動競合解決 UI（「この端末」「別の端末」「両方」）
    end
  else 鍵世代不一致 (422 KEY_REFRESH_REQUIRED)
    D1-->>Edge: 422 拒否
    Edge-->>Web: 鍵束更新を要求
    Note over Web: connectKeys → 再解除 → upgradeQueuedItems で再暗号化・再送
  end

  opt 再接続・欠落検出・画面復帰・60秒照合
    Web->>Edge: フィンガープリント照合 / GET /api/sync?cursor=N
    Edge->>D1: (user_id, workspace_id, cursor) で差分取得（最大 100 件 / 約 1 MB）
    D1-->>Edge: 暗号化イベント列 + nextCursor
    Edge-->>Web: 差分返却（GCM・CRDT・単調カーソル検証後に IDB 反映）
  end
```

### 基本フロー

1. 編集を Item Key で暗号化し、新しい `revisionId` を `mutationId` として保存します（サーバー更新日時に依存せず UUID で識別）。
2. キューの `baseVersion` と暗号文を閲覧中保管庫の WebSocket へ送信します（未接続時や別保管庫の outbox は `POST /api/sync` を使用）。両経路で同一の所有者・Vault・鍵バージョン検証と D1 CAS を実行します（新規作成は `baseVersion = 0`）。
3. 1 版につき 1 行を確定します。再送時は現在の書き込み権限と鍵世代を確認し、同一 `mutationId`・同一暗号文であれば元のイベントを返します。異なる暗号文で同一 `mutationId` を使った書き込みは拒否します。
4. D1 確定後、選択購読 WebSocket は ID・`version`・`cursor` を返します（HTTP と旧 WebSocket の ACK は暗号文も返却）。端末は送信中の変更と照合して成功した mutation のみ削除し、送信中に追加された後続編集は保持して新しい `baseVersion` を反映します。
5. `409` 競合時は両方の暗号文を保持し、共通の CRDT 履歴があれば解除中ブラウザで Yjs を自動統合して再暗号化・再送します。共通履歴のない旧形式のみ「この端末」「別の端末」「両方」の手動選択を使用します。
6. `GET /api/sync?cursor=N` は最大 100 イベントと次のカーソルを返します。古い履歴を受信しても新しいローカル状態を巻き戻しません。削除は認証された tombstone として同一経路で同期します。
7. カーソルの逆行・停止、確認済み revision のバージョン変更、同一鍵束バージョンでの内容変更をクライアントが拒否します。サーバーも自身の最新イベントより先のカーソルを拒否します。

### 競合解決・直列化・選択購読 WebSocket

- **手動競合解決**: エディタの変更と先行書き込みを待ってから最新ローカル行を採用し、リモートの認証・CRDT 検証と代替暗号文生成を完了後に `items`・`queue`・`conflicts`・`revisions` を単一の IndexedDB トランザクションで確定します（途中の保存失敗時は元の競合と outbox を保持）。
- **カーソル分離**: 個人同期カーソルは旧保管庫を含む既知の個人 Vault 間で共有し、共有ワークスペースのカーソルと受信範囲は個別に制限します。
- **排他制御と合流**: 同一ブラウザ内の同期は Web Locks で直列化し、解除中の編集タブも 1 つに制限して古いタブによるローカル編集の上書きを防ぎます。鍵ローテーション中は編集を閉じたまま排他制御を保持します。各 API 呼び出しは同一 `mutationId` を再利用し、ネットワーク順序・クライアント時計・サーバーによる平文読解を前提としません。
- **`syncNow` と初期化の合流**: 同一タブの `syncNow` は実行中 Promise を共有し、実行中に要求された追加同期まで完了してから解決します（失敗も呼び出し元へ伝播し、完了前や失敗時に成功表示しない）。定期同期・WebSocket 通知からの実行は再試行状態を表示して終了し、未処理の Promise 拒否を残しません。初期化の同時呼び出しも合流し、解除済み保管庫を再マウントでロックしません。
- **選択購読 WebSocket（`PageRoom`）**:
  - `PAGES` Durable Object は個人領域を `personal:<userId>`、共有領域を `workspace:<workspaceId>` で分離します。
  - `/api/sync/socket?notify=selective` は保管庫ごとに単一接続を使い、Hibernation attachment に接続情報・購読ページ・選択連番を保持します。本文保存は購読先に関係なく outbox 変更を送信でき、本文の受信先は該当ページを現在購読中の認可済み端末に限定します。
  - 一覧用のタイトル・アイコン・タグ・階層・順序などは別個の AES-GCM envelope にまとめ、本文のみの変更時は再利用します。D1 はページ版追記時に一覧用暗号文・削除状態・鍵世代を前版と比較して一覧変更を記録します。一覧変更は全購読端末へ配信し、該当ページ非表示の端末には一覧用 envelope のみを返します。
  - 欠落検出は一覧が直前の一覧カーソル、本文がページの CAS `version` で行います。購読変更は D1 差分取得前に確定し、その後の変更は履歴または WebSocket で受領して端末で重複除去します。保管庫名・共有権限の変更は保存後に対象接続へ認可済みの暗号化一覧を再配信します。
  - キャッシュ済み本文は即時表示し、未取得ページは一覧情報を表示したうえで本文の検証・保存後にエディタを開きます。差分は最大 100 件かつ約 1 MB のバッチで取得します。再接続・画面復帰・60 秒ごとの照合では一覧・選択ページ末尾・鍵束・ワークスペース一覧のフィンガープリントを比較します。切断中や初回接続遅延時は HTTP へフォールバックします。旧ページ / 旧 Workspace WebSocket と旧履歴（本文・一覧一体の暗号文）は互換用に維持します。
- **自動保存**: 本文の自動保存は最初の入力から 450ms 間の変更を集約し、ページ移動・非表示・手動同期で先に確定できます。暗号化後に IndexedDB の outbox へ保存し、ACK 喪失時も同一 `mutationId` で再送します。

### CRDT スナップショット・圧縮・階層投影

- **CRDT 形式**: 復号した Item 内の任意フィールド `crdt: {v:2, base, state}` に Yjs V2 状態を deflate 圧縮 + base64url で保持します（旧 `v:1` および非圧縮ペイロードとの相互読み込み・マージ互換を維持）。`base` は新規ページ ID、旧ページでは移行元リビジョン ID とし、旧データの初期操作とブロック ID を決定論的に生成して 2 端末同時移行での本文二重化を防ぎます。`prepareBody` では `Y.Map("page")` 上の重複 `blocks` を削除し、本文は BlockNote の `Y.XmlFragment`、メタデータは `Y.Map` で変更欄のみを書き込みます。遠隔変更はエディタへ直接適用してブロック全体置換による編集上書きを防ぎます。削除済みフラグはオフライン編集で解除しません。
- **自己完結スナップショットと圧縮の設計根拠**:
  - 各暗号化アイテムは単体で復号・検証・復元・競合解決できる自己完結スナップショットとします。増分デルタとチェックポイントの連鎖に依存しないことで、`409` 競合時に追加の履歴取得を必要とせず、オフライン復帰・履歴回収・鍵ローテーション・バックアップ・破損イベント隔離を独立して扱えます。
  - 256 bytes 以上の JSON 平文には暗号化前に透過的な bounded deflate（`[0x00, 0x01]` フレーミング・復号後 4 MiB 上限検証）を適用します（暗号 envelope・外側同期・D1 / DO スキーマ・バックアップ互換性バージョンは不変）。展開は AES-GCM と AAD の検証成功後に限定し、ストリーミング展開上限を適用します。保存前に実暗号文サイズ上限への適合を確認し、一時平文バイト列は処理終了時にゼロ化します。暗号文長は秘匿対象外ですが、圧縮オラクルを形成する入力構造を避けます。
  - 増分方式の再評価は、現行圧縮後もサイズ・帯域・保存コストが実測上のボトルネックとなった場合に限り、欠落・破損・回収・競合・鍵世代・復元の安全性を含めて設計します。
- **循環・欠損親の決定的投影**: 独立したページの `parentId` 同時移動は Yjs のみでは木構造を保証しないため、復号後のアプリ用一覧では循環中の最小 ID ページと存在しない親を参照するページをルートへ投影します。同一ページ集合であれば到着順に依存せず同一の木構造へ収束し、表示・編集を維持します。暗号化された元の `parentId` と CRDT 履歴は破棄しません（サーバー / D1 は平文の親子関係を読めないため DB 制約での検証は行いません）。

## 添付と PWA

- **添付ファイル**: ファイルごとに新しい 256-bit 鍵を生成して VMK でラップし、暗号文のみを IndexedDB と R2 へ保存します（添付 ID・Vault ID・鍵バージョン・用途を AAD に束縛）。ファイル名と参照はメモの暗号化ブロック内に保持します。R2 は `userId/attachmentId` 名前空間と条件付き書き込みでアクセス・上書きを制限します。表示時はメモリ内の Blob URL へ変換し、エディタ破棄時に revoke します。HTML / SVG を自動実行する表示は行いません。
- **PWA**: ビルド時にコンテンツハッシュ付きアセット一覧と `sw.js` を生成します。Service Worker がキャッシュするのは公開 HTML シェルと静的アセットのみで、`/api` は処理せず復号済みデータも保存しません。公開静的ファイルに限定して `ignoreVary` を使用し、モジュールリクエストの Origin によるオフラインキャッシュ不一致を防ぎます。更新時は既存タブを強制リロードせず、通常の Service Worker 更新ライフサイクルに従います。

## Notion インポート

- `ui/settings/notion-import.client` はファイル選択・プレビュー・実行を扱い、画面を開いたときのみ遅延ロードします。
- `application/notion-import/notion-import.client` はブラウザ内で `fflate` による制限付き ZIP 展開、BlockNote 標準 Markdown パーサーによる変換、CSV の表変換を行います。フォルダ階層から親ページを復元し、相対パスと Notion ページ ID から内部リンクを解決します。本文から参照されないファイルは別ページに保持します。
- `vault.client.importNotion` は既存の書き込み列に参加し、添付の新しい暗号 ID をページ内参照へ反映してから全ページを検証・暗号化します。IndexedDB の `items` / `revisions` / `queue` / `attachments` を単一トランザクションで追加し、失敗時はすべてロールバックします。既存アイテムは上書きしません。取り込み中に鍵世代が変わった場合は保存を中止し、ロック後に平文を UI へ戻しません。成功後は通常の outbox 同期を利用します（SSR・Server Functions・専用サーバー API は不使用）。
- ページリンクは `#page=<UUID>`（クリックでエディタ内移動）、添付リンクは `#file=<UUID>`（クライアント復号 Blob のダウンロード）、本文画像は既存の `veylo-file:` 参照へ変換します。タイトル・元ファイル名・親子関係はメモ本文とともに暗号化します。

## ページ階層・並び順とサイドバー

- **並び順（`order`）**: 暗号化 Item 本文内の有限数とし、旧データでは `0` を既定値とします。親ごとに `order` と ID で順序を決定し、深さ優先で子ページを親の直後に表示します。欠けた親や循環があってもページを重複・消失させず一覧に残します。
- **並べ替えの最適化と原子性**: 通常の並べ替えは隣接順位の中間値を用いて 1 ページのみ更新し、同順位や浮動小数点精度不足の場合のみ兄弟の順位を振り直します。複数ページ更新も暗号化完了後に単一の IndexedDB トランザクションで保存します（DB スキーマと同期プロトコルは変更不要）。並べ替えは同一階層内に限定し、親の変更は「親ページ」欄で行います。展開状態は画面内状態とし、検索・タグ・お気に入り絞り込み中は折りたたみを適用しません。内部リンク等で選択ページが変わると祖先を展開します。
- **サイドバー**: サイドバーは上部のヘッダー・検索領域と下部のタグ・設定・ロック操作を固定し、中央のナビゲーション・ページ一覧・追加操作をまとめてスクロールします（ページ一覧自体は独立スクロール領域にしない）。`scrollbar-gutter: stable` でスクロールバー有無による横ずれを防ぎ、タグが多い場合はタグ領域内でスクロールします。幅変更は Ariakit `Separator` を用いたリサイズハンドルで 200px 〜 画面幅 45% の範囲で調整・`localStorage` 保存します（モバイルはドロワーメニュー）。

## 性能と運用上の前提

- エディタの解除後遅延ロード、450ms の入力集約、暗号文の未送信集約、100 件の差分ページングで不要な処理を抑えます。検索インデックスは平文で永続化しません。
- 画像は各 5 MB 以内、アイテム暗号文は約 1 MB 以内（D1 制限への余裕）とします。
- ローカルのタイトル検索・outbox 抽出は小規模な個人用保管庫を想定しています。CRDT 履歴は暗号化スナップショットに含まれるため、長期編集でページ上限に近づく場合はページを分割してください。検索ワーカー・分散キュー・全文検索サーバーは導入していません。

## メモ専用化と旧データ互換

- 現行 Item はメモ専用であり、旧パスワード管理機能（サービス名・ユーザー名・管理対象パスワード・URL・専用メモ・パスワード生成）は廃止しています。新規鍵束は `notes` Vault 1 つのみです。
- 旧形式の 2 つの Vault とラップ済み鍵は、メモの復号と既存データのバックアップのために受け付けます。旧パスワード用暗号文は消去せず、表示・編集・新規同期要求の対象外とします。サーバーも `notes` 以外への更新と添付アップロードを拒否します。既存 SQLite の `text` 列や暗号形式は変更せず、破壊的なマイグレーションは行いません。
