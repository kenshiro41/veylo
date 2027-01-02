# アーキテクチャ

Veylo のシステム境界、モジュール責務、永続化設計、同期プロトコル v1、添付・PWA・Notion インポート、および互換性設計の正本です。

- フロントエンド状態所有・キャッシュ境界・ロック破棄: [STATE_OWNERSHIP.md](STATE_OWNERSHIP.md)
- 同期状態遷移・再接続・競合復旧の単一責務境界: [SYNC_STATE_MACHINE.md](SYNC_STATE_MACHINE.md)
- 認証・保管庫・端末承認・復旧フロー: [AUTHENTICATION.md](AUTHENTICATION.md)
- 脅威モデル・暗号形式・鍵ローテーション・信頼境界: [SECURITY.md](SECURITY.md)

## 実行境界とレイヤー構成

### システム全体構成と信頼境界

Veylo は正常なクライアント JS 配信を前提に、暗号化・復号・CRDT 統合をブラウザ内で完結させます。復号済み本文・検索インデックス・VMK・一時利用の VAK・OOB 端末承認の共有秘密はブラウザメモリのみに存在します。一方、IndexedDB の `meta` には暗号文・ラップ済み鍵束に加え、エクスポート不可（`extractable: false`）な端末秘密鍵（`DeviceKeyPair`）・未照合マーカー・端末ピンを永続化します。

承認リンク（`/device-approval` 等）は `apps/web/src/client.tsx` がルーターや監視の起動前に URL fragment を除去（除去失敗時は起動停止）して共有秘密をメモリへ移したうえでアプリを動的ロードし、Service Worker も `/device-approval` を汎用キャッシュフォールバック対象外とします。通常の初回端末追加では独立経路での真正性確認・受取側の鍵束/Grant 検証・ローカル照合（未照合マーカー消費）の確定が必須であり、サーバー承認や Passkey PRF 単独では解除・同期に進みません（代替経路として QR / 承認リンクの MAC 相互照合と手動の双方向照合があり、全端末喪失時は復旧キーによる別経路の復旧を使用。OOB 共有秘密の搬送前提・ロック後の再認証境界・旧配布世代の保証範囲は [SECURITY.md](SECURITY.md) / [AUTHENTICATION.md](AUTHENTICATION.md) を参照）。Cloudflare 側のレート制限値・Cron・バインディング名は `apps/web/deployment-settings.ts` / `apps/web/cloudflare.config.ts` を正本とします。

```mermaid
flowchart TB
  subgraph CLIENT["クライアント（ブラウザ / 正常な JS 配信が前提）"]
    direction TB
    subgraph SHELL["起動境界・公開シェル・PWA"]
      BOOT["client.tsx 早期境界<br/>承認リンク fragment 除去後に bootstrap を動的 import<br/>（除去失敗時は起動停止・秘密はメモリのみ）"]
      START["TanStack Start Router<br/>（保管庫ルートは ssr: false / ClientOnly）"]
      SW["Service Worker (sw.js)<br/>公開シェル・静的アセットのみキャッシュ<br/>（/api/*・/device-approval は対象外）"]
    end

    subgraph APP_LAYERS["Presentation / Application"]
      UI["UI (apps/web/src/ui)<br/>React 19 / Ariakit / TanStack Store / 遅延 BlockNote"]
      VAULT["Application (apps/web/src/application)<br/>vault.client / Lifecycle / Account / OOB 承認 / Backup / Import"]
      SYNC["同期制御 (@veylo/sync, VaultSync, VaultStream, PageSocket)<br/>Web Locks 排他制御・直列化"]
    end

    subgraph DOM["Domain・CRDT・Crypto"]
      CORE["@veylo/core<br/>Item / 階層・並び順・循環投影"]
      CRDT["Yjs (ページ単位 Y.Doc)<br/>自己完結スナップショット"]
      CRYPTO["@veylo/crypto (Web Crypto)<br/>AES-256-GCM + AAD / VAK 一時利用と sealedVak /<br/>extractable: false な VMK・端末秘密鍵"]
    end

    subgraph LSTORE["ローカル永続ストア（平文メモ・OOB 共有秘密は保存しない）"]
      IDB["IndexedDB (Dexie)<br/>アカウント別分離ストア<br/>暗号文 / outbox / 履歴 / 競合 / 添付 / 鍵束・端末秘密鍵・未照合マーカー・ピン"]
      LS["localStorage<br/>非機密アカウントレジストリ・UI 設定"]
    end

    BOOT --> START
    START --> UI
    SW -. 静的アセット .-> BOOT
    UI --> VAULT
    UI --> CRDT
    VAULT --> CORE
    VAULT --> CRDT
    VAULT --> CRYPTO
    VAULT --> SYNC
    VAULT --> IDB
    VAULT --> LS
    SYNC --> CRYPTO
    SYNC --> IDB
  end

  OOB["独立帯域外経路（通常端末追加の必須確認）<br/>QR/承認リンク（メモリ限定秘密による MAC 照合）または手動の双方向照合"]

  subgraph EXT["外部サービス"]
    TURNSTILE["Cloudflare Turnstile<br/>未認証登録・ログイン・匿名 API 保護"]
    POSTHOG["PostHog<br/>本番限定・許可リスト方式サニタイズ例外監視"]
  end

  subgraph EDGE["Cloudflare Edge（保管庫・安全確認 Worker + 非信頼永続層）"]
    direction TB
    FRAME["安全確認専用 Worker (apps/verification/worker.ts)"]
    subgraph WORKER["保管庫 Cloudflare Worker (apps/web/src/server.ts)"]
      ENTRY["Worker Entry (fetch / scheduled)<br/>公開シェル・静的アセット配信 / CSP nonce・ヘッダー / Cron 掃除"]
      HONO["@veylo/api (Hono)<br/>/api/* 認証・端末認可・Rate Limit・WS Upgrade 検証"]
      ENTRY -- "/api/*" --> HONO
    end

    DO["PageRoom Durable Object (Hibernation)<br/>内部 binding 経由の選択購読 WS・接続後再認可"]
    REPO["@veylo/db (Drizzle ORM)<br/>D1ItemRepository / D1AccountRepository"]
    D1[("Cloudflare D1<br/>暗号文・同期イベント・鍵束・認証/端末/承認要求/共有メタデータ")]
    R2[("Cloudflare R2<br/>所有者名前空間 + 登録済み objectKey の暗号化添付")]

    HONO <-->|"内部 binding (PAGES)"| DO
    HONO --> REPO
    HONO --> R2
    DO --> REPO
    ENTRY -. Cron 期限切れ認証掃除 .-> REPO
    REPO --> D1
  end

  ENTRY -- "公開シェル / 静的アセット配信" --> BOOT
  OOB -. 承認リンク受領 .-> BOOT
  OOB -. QR / 手動照合（通常初回追加に必須） .-> VAULT
  SYNC -- "HTTP JSON (Valibot / SameSite=Strict Cookie)" --> HONO
  SYNC <-->|"選択購読 WebSocket (Origin・セッション検証後に Upgrade)"| HONO
  VAULT -- "暗号化添付 PUT/GET" --> HONO
  UI -. 別オリジン iframe .-> FRAME
  FRAME -. ローダー .-> TURNSTILE
  ENTRY -. Siteverify .-> TURNSTILE
  VAULT -. 固定コード例外のみ .-> POSTHOG
```

### モノレポ構成とパッケージ依存関係

`apps/*` と `packages/*` は一方向の依存関係を保ち、公開時は `apps/web` が `apps/api` を同一 Worker へバンドルします。

```mermaid
flowchart TD
  WEB["@veylo/web"] -- "同一 Worker バンドル" --> API["@veylo/api"]
  WEB --> PSYNC["@veylo/sync"]
  WEB --> APICLI["@veylo/api-client"]
  WEB --> STORAGE["@veylo/storage"]
  WEB --> CORE["@veylo/core"]
  WEB --> CRYPTO["@veylo/crypto"]
  WEB --> SHARED["@veylo/shared"]

  API --> AUTH["@veylo/auth"]
  API --> CRYPTO
  API --> DB["@veylo/db"]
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
- **Application (`apps/web/src/application`, `packages/sync`)**: 機能別サブディレクトリ（`account`・`attachments`・`backup`・`devices`・`lifecycle`・`notion-import`・`observability`・`pages`・`sync`・`workspaces`）にユースケースを配置します。UI は `application/vault.client.ts` から公開操作を個別に利用します。
  - `vault-features.client.ts` の `createVaultFeatures(runtime)` が本番・隔離テスト・ローカル計測で同じ依存関係を組み立てます。`vault-dependencies.client.ts` で各機能が使う操作を所有者ごとの `Pick` で指定し、補助処理は必要な部分だけを受け取ります。同期からのセッション再確認とセッション切替時の同期停止など、循環する参照だけを getter で遅延し、コンストラクタでは読みません。
  - `VaultTransitions` が世代検査・排他・書き込み待機、`PageSession` が保存連番・ドキュメント参照と破棄、`VaultConnections` が同期・端末購読を担当します。`VaultScope` は現在の保管庫と件数を導出し、`VaultErrors` はセッション確認と通知を調整します。
  - 認証・セッション確立・ログアウトはそれぞれ `VaultAccountAuth`・`VaultAccountSession`・`VaultAccountLogout` が担当します。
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

表中のパスは `apps/web/src/` 配下（`.ts` / `.tsx` 省略）を示します。

| モジュール                                                                | 所有する責務                                                                                     |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `ui/app.client`                                                           | 保管庫の段階に応じた画面組み立て、表示中パネル、初回の復旧キー表示                               |
| `ui/hooks/use-app-lifecycle`                                              | React のマウント・アンマウント、ロック通知、テーマ表示                                           |
| `application/lifecycle/browser-lifecycle.client`                          | 初期化、自動ロック、定期同期、購読スコープ、ブラウザイベントと後始末                             |
| `application/lifecycle/auto-lock.client`                                  | 自動ロック時間の許容値・既定値・非機密設定の保存と変更通知                                       |
| `application/app-link.client`                                             | ワークスペース招待リンクおよび旧形式承認リンクの解析と検証                                       |
| `application/devices/device-approval-link.client`                         | 起動境界（`client.tsx`）での承認リンク早期受領・fragment 除去（失敗時は起動停止）                |
| `application/pages/page-search.client`                                    | メモ本文・ページメンション・添付名・タグ・タイトルの検索文字列と一致判定                         |
| `application/pages/page-links-model` / `editor-page-mention.client`       | ページ ID 正本の内部メンション（`pageMention`）、`#page=<UUID>` 検証、メモリ限定バックリンク導出 |
| `ui/account/gate.client`                                                  | 保管庫作成・解除の入力と表示                                                                     |
| `ui/workspaces/workspace.client`                                          | レイアウト、幅変更、モバイル表示、ページ一覧の導出                                               |
| `ui/pages/sidebar.client`                                                 | 検索・絞り込み（内部の `PageTree` が階層開閉・並べ替えを所有）                                   |
| `ui/editor/document.client`                                               | props から文書・プロパティを描画するステートレス表示                                             |
| `ui/hooks/use-page-links`                                                 | ハッシュと内部リンク、添付ダウンロードと Blob URL の寿命管理                                     |
| `ui/settings/settings.client` / `ui/workspaces/workspace-settings.client` | 設定とワークスペース操作（各フォームが自身の入力を所有）                                         |
| `ui/panels.client` / `ui/settings/restore.client`                         | ダイアログ切り替えと、履歴・競合・削除・復元ごとの状態・非同期取得                               |
| `application/account/passkeys.client`                                     | WebAuthn 登録・ログイン・再認証、クライアント内の PRF 鍵導出                                     |
| `application/backup/backup.client`                                        | 確定版・未送信状態を含むバックアップ生成・検証と、既存を壊さない不足分の原子的復元               |
| `application/notion-import/notion-import-storage.client`                  | 添付参照の置換、検証・暗号化、取り込みレコードの一括保存                                         |
| `application/sync/vault-sync.client`                                      | 同期スケジューリング・合流、`push` / `pull` / `catchUp` 調整、CRDT 自動統合、公開状態            |
| `application/sync/page-socket.client`                                     | WebSocket の再接続・バックオフ・429 抑止・Turnstile / セッション検証・HTTP フォールバック        |
| `application/sync/vault-stream.client`                                    | 選択購読ストリームの差分適用・欠落追いつき・単調 `navigation-cursor` 管理                        |
| `application/observability/error-tracking.client`                         | 本番限定の PostHog 例外分類・許可リスト方式サニタイズ・レート制限                                |
| `packages/sync`                                                           | `withSyncLock` による直列化、outbox 集約・ACK 照合・単調版管理・pull 適用                        |

### 編集・UI フォーム・エラー伝播の不変条件

- **オフラインコード依存**: Notion 保存モジュールは起動時から読み込める軽量な依存に保ち、CRDT は解除時に読み込まれた同一モジュールを利用します。機能分割によってオフライン操作に新たなコード取得を要求しません。
- **部分更新と書き込み直列化**: ページの通常編集は `updatePage(id, changes)` に変更フィールドのみを渡し、呼び出し時の最新状態へ反映します。新規作成・履歴復元の全体保存は `save` を使います。本文保存も部分更新に統一し、遅延保存が古い描画値でタイトルやタグを上書きしないようにします。同期による再読み込みは復号中に追加された書き込みの完了を待ち、最新のページ文書から表示状態を構築します。バックアップ・削除もエディタの未保存変更を確定してから実行します。
- **フォーム所有と非同期操作**: バックアップ・鍵更新の各フォームは入力を独自に所有し、タブ離脱時に破棄します。`useAsyncAction` が送信中・結果表示・重複送信抑止・画面離脱後の成功表示と完了処理の抑止を担い、開始済み操作の失敗は画面を閉じていても共有エラー通知へ届けます。ワークスペース所属ダイアログは切り替え時に状態を作り直し、保管庫全体の復元画面は復元完了まで維持します。同期件数と接続表示はそれぞれ小さな表示コンポーネントのみでストアを購読します。
- **失敗伝播とロック優先**: 初期化では認証なし・ネットワーク断のみローカル利用として扱い、それ以外の異常は通知します。同期失敗は呼び出し元へ返し、定期処理・WebSocket 通知では `syncInBackground` が失敗を受けて再試行表示・必要なエラー通知へ変換します。書き込み列の回復用 `catch` は呼び出し元へ返す元の Promise を置き換えません。ロックは保存失敗で鍵の破棄が妨げられないよう継続します。

### ゼロ知識暗号の鍵階層

すべての暗号化・ラップは AES-256-GCM（用途別 AAD 束縛）で行います。通常の初回端末追加ではサーバー承認や PRF 単独では解除・同期に進まず、独立経路での真正性確認（QR / 承認リンクのメモリ限定共有秘密による MAC 照合、または手動の双方向照合）、受取側の鍵束・Grant 検証、およびローカル照合（未照合マーカー消費）の確定を経由します。全端末喪失時の復旧は復旧キーを用いる別経路です（OOB 共有秘密の搬送前提・トラストアンカー・鍵ローテーションの正本は [AUTHENTICATION.md](AUTHENTICATION.md) / [SECURITY.md](SECURITY.md) を参照）。

```mermaid
flowchart TD
  subgraph UNLOCK["解除・認証起点（クライアント内）"]
    PRF["Passkey PRF → HKDF で KEK 導出<br/>（通常初回追加では独立確認が別途必須）"]
    REC["復旧キー（全端末喪失時の別経路復旧<br/>2 要素復旧時は Ed25519 署名鍵も導出）"]
    OOB_TRUST["独立経路確認（通常初回追加の共通必須条件）<br/>QR/承認リンク（メモリ限定秘密 MAC）または手動双方向照合"]
    GRANT["DeviceKeyGrant（一時 ECDH + ECDSA 署名）"]
    OOB_TRUST -. 独立照合・Grant 検証 .-> GRANT
  end

  VAK["VAK（保管庫アクセス鍵）<br/>生バイトは使用後ゼロ化 / 解除中は extractable: false 一時封印鍵で sealedVak 保持"]

  subgraph VAULT_KEYS["Vault 世代鍵（extractable: false の CryptoKey）"]
    VMK["個人 notes VMK（現行 + previous 過去世代）"]
    WSKEY["共有ワークスペース鍵（現行 + 過去世代）"]
  end

  subgraph DATA_KEYS["データ鍵・暗号文エンベロープ"]
    NAV["一覧用 envelope（page-navigation AAD）<br/>Vault 世代鍵で直接暗号化・本文のみ変更時は再利用"]
    ITEMKEY["Item Key（リビジョン毎 32B）"]
    BODY["本文用 envelope（CRDT + 本文）<br/>256B 以上かつ縮小する場合のみ bounded deflate"]
    ATTKEY["Attachment Key（ファイル毎 256-bit）"]
    ATT["暗号化添付（IndexedDB / R2）"]
    NAME["アカウント表示名暗号文（AAD に userId 束縛）"]
  end

  PRF -- "KEK でアンラップ" --> VAK
  REC -- "復旧ラップ解除" --> VAK
  GRANT -- "端末秘密鍵でアンラップ" --> VAK

  VAK -- "master ラップ解除" --> VMK
  VMK -- "wrapWorkspaceKey / access" --> WSKEY

  VMK -- "直接暗号化" --> NAV
  WSKEY -- "直接暗号化" --> NAV
  VMK -- "ラップ" --> ITEMKEY
  WSKEY -- "ラップ" --> ITEMKEY
  ITEMKEY --> BODY

  VMK -- "ラップ" --> ATTKEY
  WSKEY -- "ラップ" --> ATTKEY
  ATTKEY --> ATT
  VMK --> NAME
```

## 永続化

### 永続化データモデル全体像

クライアントのアカウント分離ストアと Cloudflare D1 / R2 の関係です。OOB 端末承認の共有秘密は D1・IndexedDB のいずれにも永続化せず、D1 `device_approval_requests` には公開要求・request MAC・期限・セッション紐付け・確定結果のみを保持し、IndexedDB `meta` には未照合マーカーとピンを保持します。各オブジェクトストアと D1 テーブルの詳細は直下の表および `packages/db/src/schema.ts` を正本とします。

```mermaid
flowchart LR
  subgraph BROWSER["ブラウザ永続ストア"]
    direction TB
    LS["localStorage<br/>非機密レジストリ・UI 設定"]
    subgraph IDB["IndexedDB (アカウント分離)"]
      IDB_ITEMS["items（確認済み版）"]
      IDB_QUEUE["queue (outbox: baseVersion)"]
      IDB_REV["revisions（確認済み版・基準版・初期基準版）"]
      IDB_CONF["conflicts（検証済み競合のみ）"]
      IDB_ATT["attachments"]
      IDB_META["meta<br/>鍵束 / pendingKeys / カーソル /<br/>端末秘密鍵 / 未照合マーカー・ピン / unverified・quarantine<br/>※OOB 共有秘密は非保存"]
    end
  end

  subgraph CLOUDFLARE["Cloudflare 永続ストア"]
    direction TB
    subgraph D1_AUTH["D1: 認証・端末・鍵配布"]
      T_USERS["users"]
      T_PASSKEYS["passkeys"]
      T_DEVICES["devices"]
      T_SESSIONS["sessions"]
      T_CHAL["auth_challenges"]
      T_GRANTS["device_key_grants"]
      T_APR["device_approval_requests<br/>公開要求・request MAC・期限・確定結果<br/>※共有秘密は非保存"]
    end

    subgraph D1_SYNC["D1: 保管庫・同期・添付メタデータ"]
      T_VAULTS["vaults（種別・鍵世代）"]
      T_VKEYS["vault_keys"]
      T_EVENTS["sync_events（追記専用・単調 cursor）"]
      T_ATT["attachments（vaultId・登録済み objectKey）"]
    end

    subgraph D1_WS["D1: 共有ワークスペース"]
      T_WS["workspaces（vaults.id 参照・暗号化メタデータ）"]
      T_WMEM["workspace_members"]
      T_WINV["workspace_invitations"]
    end

    R2[("R2 暗号化添付<br/>所有者名前空間 + 登録済み objectKey")]
  end

  IDB_QUEUE -- "push (CAS)" --> T_EVENTS
  T_EVENTS -- "WS 選択配信 / pull" --> IDB_ITEMS
  T_EVENTS -. 履歴同期 .-> IDB_REV
  IDB_META <--> T_USERS
  IDB_META <--> T_GRANTS
  IDB_META <--> T_APR
  IDB_ATT -- "暗号化実体" --> R2
  IDB_ATT -- "登録・参照" --> T_ATT
  T_ATT -. objectKey 参照 .-> R2
  T_USERS --> T_VAULTS
  T_VAULTS --> T_VKEYS
  T_VAULTS --> T_EVENTS
  T_VAULTS --> T_ATT
  T_VAULTS --> T_WS
  T_USERS --> T_PASSKEYS
  T_USERS --> T_DEVICES
  T_DEVICES --> T_SESSIONS
  T_DEVICES --> T_GRANTS
  T_DEVICES --> T_APR
  T_WS --> T_WMEM
  T_WS --> T_WINV
```

### クライアント永続化（IndexedDB / localStorage）

IndexedDB はアカウントおよびローカル専用保管庫ごとに `veylo-account-<accountId>` へ分離します（`packages/storage/src/accounts.ts`, `index.ts`）。`localStorage` には最小限の非機密レジストリ `veylo-accounts-v1`（`activeAccountId`・`pendingLogoutAccountId`・アカウント ID / 種別 `cloud` or `local` / 最終利用時刻）と UI 非機密設定のみを保持します。旧単一ストア `veylo-v1` が残存する場合は、初回起動時に冪等かつクラッシュセーフな `migrateLegacyStore` で対象アカウントのストアへ移行します。

| オブジェクトストア | 内容                                                                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `items`            | 暗号化アイテムと最後に確認したサーバーバージョン                                                                                       |
| `queue`            | 暗号化 mutation と `baseVersion`（未送信の同一アイテムは最新へ集約）                                                                   |
| `revisions`        | 暗号化リビジョン（確認済み同期版 `version` と未送信 mutation の基準版 `baseVersion`・初期基準版 `initialBaseVersion` を区別して保持）  |
| `conflicts`        | ID/Vault・認証・CRDT/版の検証を通過したローカル・リモートの両暗号文                                                                    |
| `attachments`      | 暗号化ファイルとアップロード状態                                                                                                       |
| `meta`             | ラップ済み鍵束、資格情報別ラップ、鍵束バージョンと候補、カーソル、接続アカウント ID、端末秘密鍵、未照合マーカー・ピン、未認証/隔離記録 |

- タイトル・本文・タグ・親子関係・復旧キー・生 PRF 出力・ファイル名・OOB 承認共有秘密を平文で永続化しません。復号後の一覧と検索はメモリ上のみです。
- 書き込みは直列化し、IndexedDB トランザクションで `items`・`queue`・`revisions` を原子的に更新します。通信に失敗しても outbox は削除しません。バックアップは認証済みの確定版および未送信状態を保持し、復元時は既存の新しい状態を上書きせず不足レコードを原子的に復元します（マニフェスト検証の詳細は [SECURITY.md](SECURITY.md) を参照）。
- 本文の自動保存待ちを含む未保存ページは同期用 outbox と区別して表示します。端末保存は IndexedDB のトランザクション完了で確定します。未同期件数を反映してから未保存表示を解除し、ローカル専用保管庫では outbox を未同期と表示しません。各編集に連番を付与し、古い書き込みの完了で新しい未保存編集を消しません。保存失敗時は表示から再試行でき、保存前の画面離脱時はブラウザへ警告を要求します。ロック時は待機中に追加された書き込みまで待ちますが、保存失敗時も鍵と平文を破棄し、未保存内容を破棄した旨の警告を残します（保存前のブラウザクラッシュや OS 強制終了からの復元は保証しません）。

### サーバー永続化（Cloudflare D1 / R2）

`D1ItemRepository` が `core/ItemRepository` を実装し、`D1AccountRepository` がユーザー・認証・端末・鍵束・ファイルメタデータの永続化を所有します。Hono ルートは SQL / Drizzle を直接呼び出しません。暗号形式・mutation・cursor・競合の転送形式は D1 固有型を含みません（DB 移行時は Repository と SQL / マイグレーションを差し替え可能。Turso / Neon アダプターは未実装）。

| テーブル                   | 主な責務                                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `users`                    | アカウント ID、ラップ済み鍵束、`bundleVersion` CAS、`accessKeyVersion`、復旧公開鍵                                |
| `devices`                  | 端末トークンのハッシュ、承認/失効状態、表示名、ECDSA / ECDH 公開鍵、フィンガープリント                            |
| `passkeys`                 | credential ID、公開鍵、counter、transports、表示名、種別、バックアップ状態                                        |
| `sessions`                 | 現行のハッシュ・ログアウト用の系列 ID、認証・操作時刻、絶対期限、端末 ID、credential ID                           |
| `shares`                   | 外部閲覧用の暗号文、発行者・個人保管庫・ページの ID、発行・失効時刻。停止後は暗号文を消去し ID の再登録を防ぐ     |
| `vaults`                   | 所有者、`notes` / `workspace` 種別、暗号/鍵バージョン、更新日時、削除状態                                         |
| `vault_keys`               | 各世代の KEK / 復旧鍵でラップした VMK                                                                             |
| `key_history_segments`     | 個人・共有 VMK の認証付き履歴セグメント。保管庫 ID と世代で特定し、追加後は履歴を保持する                         |
| `registration_key_history` | ローカル保管庫の同期登録で仮保存する個人鍵履歴。登録チャレンジの期限を持つ                                        |
| `write_budgets`            | 保存種別ごとの操作者・保管庫の直近の時間枠、使用量、上限                                                          |
| `sync_events`              | 各版の暗号文、ページ版、同期カーソル、mutation ID、一覧変更フラグ                                                 |
| `auth_challenges`          | 目的・ユーザー/セッションに束縛した使い捨て challenge                                                             |
| `device_key_grants`        | 承認済み端末ごとの署名付き ECDH 鍵共有（VAK ラップ）                                                              |
| `device_approval_requests` | OOB 端末承認の公開要求、request MAC、有効期限、セッション紐付け、確定結果（共有秘密非保存。原子性は SECURITY.md） |
| `attachments`              | 添付 ID、所有者、`vaultId`、登録済み R2 `objectKey`                                                               |
| `workspaces`               | 共有ワークスペースの所有者・暗号化メタデータ（`vaults.id` 参照、鍵世代は `vaults`）                               |
| `workspace_members`        | ワークスペース参加者、権限（`viewer` / `editor`）、ラップ済み共有鍵                                               |
| `workspace_invitations`    | 招待トークンのハッシュ、有効期限、付与権限、暗号化鍵                                                              |

- ページの最新状態・履歴・同期イベントは、追記専用の `sync_events` の同一行を参照します。
- ページ ID と版の索引で最新行を参照し、セッション・保管庫・鍵世代の認可と CAS を`INSERT … SELECT … RETURNING` で検査します。直後の `changes() = 1` で新規行だけを計上し、同じ D1 batch で操作者と保管庫のどちらかが上限を超えると CHECK 制約で全体を取り消します。競合・認可拒否・冪等再送は加算しません。時間枠は同じ行を再利用し、既存履歴は遡及計上しません。
- 新規添付は R2 PUT 前に予算を確認し、D1 登録時に同じ方式で確定します。事前予約は行わず、並行 PUT の一時消費を許容して中断時の予約残留を避けます。敗者は自分が作成した未登録オブジェクトだけを回収します。強制終了や回収失敗時は既存の棚卸し対象です。
- 保管庫別の差分取得は `(user_id, workspace_id, cursor)`、一覧変更はその部分索引を使用します。`cursor` は全保管庫共通の SQLite `INTEGER PRIMARY KEY AUTOINCREMENT` です。移行 0029（`0029_account_erasure.sql`）で既存カーソルを保存し、最大行を削除しても確定済みの番号を再利用しません。
- 鍵束 CAS と `vaults` / `vault_keys` への投影は SQLite トリガーで確定します。

### 保存と回収の方針

[隔離環境で確定した退会](ACCOUNT_ERASURE_DESIGN.md)の所有範囲と[完全削除時の添付回収](#ゴミ箱の完全削除と添付回収)を除き、同期イベント、削除を示す tombstone、復号に必要な過去鍵、登録済みの R2 添付は期限を設けず保持します。R2 の即時回収は、登録処理自身が作成して登録されなかったオブジェクトに限ります。事後棚卸しは D1 の登録キーと R2 のキー・サイズを読み取り専用で照合し、未登録候補・登録済みで実体が欠落したもの・追加バイト数を把握します。添付を参照する本文は暗号化されており、過去版・未送信編集・端末バックアップにも参照が残ります。運用の判断基準は [OBSERVABILITY.md](OBSERVABILITY.md#保存容量と接続の予算) を参照してください。

将来的に回収機能を実装する場合は、次の条件を満たす設計と検証が必要です（現時点では未実装）。

- **D1 履歴を圧縮・削除する場合**: 公開済みカーソルを再利用しない採番、範囲外カーソルを明示する応答、一覧と各ページの認証済みスナップショット・削除状態・復号鍵を揃えます。初回同期と古い端末の再同期は全件の検証・永続化後にカーソルを確定し、復帰中のローカル履歴・競合・outbox を保持したまま鍵更新と競合を既存権限で処理します。保持する過去版の範囲と復元方法、ACK 喪失時に同一結果を返す再送記録とその期限超過時の扱いを定義します。
- **未登録 R2 オブジェクトを回収する場合**: 試行ごとの永続的な予約を作成し、期限切れ予約を回収状態へ遷移させてから、そのキーへの後続登録を原子的に拒否します。オブジェクト一致と未登録を検証し、中断後も冪等に再試行します。試行キーは再利用せず、遅延完了した PUT を再棚卸しで検出できる期間は回収状態を保持します。整合する D1 / R2 の復旧点から参照されるオブジェクトも保持します。登録済み添付の回収は完全削除時の参照検証を通ったものに限ります（現行の所有者プレフィックス単位の一律期限削除を設定すると登録済み添付も削除されます）。
- **回帰検証条件**: 登録と回収の競合、回収処理後に完了する PUT、中断箇所ごとの再試行、登録済みオブジェクトの保持、古いカーソル・tombstone・鍵更新を伴う復帰、ACK 喪失再送での単一版と outbox 保持を確認します。隔離した D1 / R2 を復元し全対象が復号できることも確認します。

## 同期プロトコル v1

### 編集・選択購読・競合解決シーケンス

編集から暗号化・ローカル確定・認可/鍵世代検証・D1 CAS・選択配信・競合解決・ストリーム追いつきまでの流れです。WebSocket と同期コーディネーターの詳細な状態遷移は [SYNC_STATE_MACHINE.md](SYNC_STATE_MACHINE.md) を参照してください。

```mermaid
sequenceDiagram
  autonumber
  actor User as ユーザー
  participant Web as Web クライアント
  participant IDB as IndexedDB
  participant Edge as Hono API / PageRoom DO
  participant D1 as Cloudflare D1
  participant Peer as 他端末

  User->>Web: ページ編集（本文 / 一覧属性）
  Note over Web: 本文は 450ms 集約後（連続入力時は最長 2 秒）にリビジョン毎の Item Key で暗号化<br/>一覧 envelope は Vault 世代鍵で直接暗号化（本文のみ変更時は再利用）
  Web->>IDB: 単一 Tx で原子保存 (items / queue / revisions)

  Note over Web: Web Locks (withSyncLock) で同一ブラウザ内同期を直列化
  alt 閲覧中保管庫の選択購読 WS 接続済み
    Web->>Edge: WS push (暗号文, baseVersion, mutationId)
  else 未接続 / 別保管庫の outbox
    Web->>Edge: POST /api/sync (暗号文, baseVersion, mutationId)
  end

  Note over Edge: 書き込み前検証（承認済みセッション・権限・Vault 鍵世代）
  Edge->>D1: 単一文 INSERT ... SELECT ... RETURNING（認可・権限・鍵世代・版 CAS）<br/>※0行時は同一 mutationId 再送照合と readConflict で原因を判定

  alt 正常確定 / 同一 mutationId・同一暗号文の冪等再送
    D1-->>Edge: 確定イベント (version, cursor, 一覧変更の有無)
    Edge-->>Web: ACK（選択購読 WS は ID・version・cursor）
    Web->>IDB: 確認済み版・基準版/初期基準版を照合し outbox 削除（後続編集は保持）
    Edge-->>Peer: 宛先を再認可して選択配信<br/>（購読中: 本文+一覧 / 非表示: 一覧変更時のみ一覧配信・本文のみ変更時は非配信）
  else 認可・権限・鍵世代不一致（事前検証または D1 再検証で拒否）
    Edge-->>Web: HTTP 401/403/422 または WS error フレーム（status / code）
    Note over Web: 鍵世代不一致 (422 KEY_REFRESH_REQUIRED) は<br/>鍵束更新・再解除後に upgradeQueuedItems で再暗号化・再送
  else 版競合（認可・鍵世代一致のうえで baseVersion 不一致）
    D1-->>Edge: 最新リモート暗号文・version
    Edge-->>Web: HTTP 409 / WS error (status: 409) + リモート暗号文
    Note over Web: ID/Vault・認証・CRDT/版を検証<br/>（未認証→unverified / 認証済み不正本文→quarantine / 妥当な競合のみ conflicts へ保存）
    Web->>IDB: 検証結果に応じて unverified / quarantine / conflicts へ保存
    alt 妥当な競合かつ共通 CRDT 履歴あり（解除中ブラウザ）
      Note over Web: Yjs 自動統合 → 再暗号化 → 単一 Tx で永続化後に live Y.Doc へ統合・再送
      Web->>IDB: 統合結果を単一 Tx で保存（成功後に live Y.Doc 反映）
    else 妥当な競合かつ共通履歴なしの旧形式
      Web-->>User: 手動競合解決 UI（「この端末」「別の端末」「両方」）
    end
  end

  opt 再接続・欠落検出・画面復帰・定期照合
    alt 選択購読 WS 接続中
      Web->>Edge: WS ping
      Edge-->>Web: WS status（一覧 cursor・ページ version・鍵束/ワークスペースのフィンガープリント）
      Note over Web: ローカル位置・フィンガープリントと比較し、差異・欠落時のみ差分取得
      Web->>Edge: WS read（不足分の一覧 cursor または本文 version を指定）
      Edge->>D1: 対象ストリームの差分取得
      D1-->>Edge: 暗号化イベント列
      Edge-->>Web: ストリーム差分返却（GCM・CRDT・単調位置検証後に反映）
    else HTTP フォールバック
      Web->>Edge: GET /api/sync?stream=navigation|pageId または通常 pull (cursor=N)
      Edge->>D1: 差分取得
      D1-->>Edge: 暗号化イベント列 + nextCursor
      Edge-->>Web: 差分返却（検証後に IDB 反映）
    end
  end
```

### 基本フロー

1. 編集を Item Key で暗号化し、新しい `revisionId` を `mutationId` として保存します（サーバー更新日時に依存せず UUID で識別）。
2. キューの `baseVersion` と暗号文を閲覧中保管庫の WebSocket へ送信します（未接続時や別保管庫の outbox は `POST /api/sync` を使用）。両経路で同一の所有者・Vault・鍵バージョン検証と D1 CAS を実行します（新規作成は `baseVersion = 0`）。
3. 1 版につき 1 行を確定します。再送時は現在の書き込み権限と鍵世代を確認し、同一 `mutationId`・同一暗号文であれば元のイベントを返します。異なる暗号文で同一 `mutationId` を使った書き込みは拒否します。
4. D1 確定後、選択購読 WebSocket は ID・`version`・`cursor` を返します（HTTP と旧 WebSocket の ACK は暗号文も返却）。端末は送信中の変更と照合し、確認済み版（`version`）と未送信 mutation の基準版（`baseVersion`）・初期基準版（`initialBaseVersion`）を区別して再送 ACK を検証したうえで成功した mutation のみ削除し、送信中に追加された後続編集は保持して新しい `baseVersion` を反映します。
5. `409` 競合時は ID/Vault・暗号文・認証・CRDT/版を検証し、未認証は `unverified`、認証済み不正本文は `quarantine` へ隔離し、妥当な競合のみ両暗号文を `conflicts` へ保持します。共通の CRDT 履歴があれば解除中ブラウザで Yjs を自動統合して再暗号化し、単一トランザクションで永続化に成功した後に live `Y.Doc` へ統合・再送します。共通履歴のない旧形式のみ「この端末」「別の端末」「両方」の手動選択を使用します。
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
  - キャッシュ済み本文は即時表示し、未取得ページは一覧情報を表示したうえで本文の検証・保存後にエディタを開きます。差分は最大 100 件かつ約 1 MB のバッチで取得します。本文・一覧一体の旧暗号文も読み取れます。
  - 再接続・画面復帰・60 秒ごとの照合では一覧・選択ページ末尾・鍵束・ワークスペース一覧のフィンガープリントを比較します。WebSocket の `status` は HTTP の `/api/workspaces` と同じ参加 ID・参加時の鍵世代・鍵更新待ち状態を含む一覧からフィンガープリントを計算し、参加状態の変更通知にも同じ一覧を使います。
  - 共有の旧ページ単位接続には `409 CLIENT_UPDATE_REQUIRED` で更新を求め、休止から復帰した旧接続の最初のフレームは `1012 SYNC_REQUIRED` で切断します。現行クライアントは未確認の変更を outbox に保持してスコープ単位で再接続し、切断中や接続遅延時は HTTP へフォールバックします。
  - **リアルタイムプレゼンス・カーソル（`type: "awareness"`）**: 共有スコープの選択購読 WebSocket 上で、同一ページを購読中の認可済み接続へ一時的な E2EE プレゼンス / カーソル更新を中継します。D1 への永続化は行わず、送信元セッションからサーバーが付与した `senderId` と購読先を毎回 D1 で再認可します。ペイロードは現行世代の共有鍵（VMK）と AAD `["veylo", 1, "page-awareness", vaultId, pageId, senderId, keyVersion]` で暗号化され、旧世代や AAD 不一致・不正な `clientID` 上書きはクライアントで破棄します。
- **本文の自動保存**: 最後のローカル変更から 450ms 後、連続入力中は最初の未保存変更から最長 2 秒で書き込み列に投入します。ローカルの Undo / Redo も保存対象です。IME 変換中の未確定入力（本文・タイトル）は未保存状態のみ記録して履歴化・送信を保留し、`compositionend` の DOM 反映後マイクロタスクで確定文字列だけを投入します。ページ移動、非表示、離脱確認、ロック、手動同期では IME 変換途中も含めて待機分を先に投入します。各イベントは非同期処理の完了を保証しません。ブラウザの凍結や OS による終了後に復元できる範囲は、端末に残っている確定済みの暗号文までです。送信前の変更は再起動後も outbox に残り、ACK 喪失時は同一 `mutationId` で再送します。
- **保存と同時編集**: 本文は編集済みの同じ Y.Doc を書き込み実行時に読み取ります。同じ文書から取得したスナップショットは、保存済みの版に差分がなければ一時 Y.Doc に復元せず暗号化します。待機開始時のブロックを再適用すると、その後の入力や受信した変更を上書きするためです。統合できない別の CRDT 基点からの再読み込みでは未保存の文書を破棄しません。履歴復元は明示的な置換として扱います。
- **共有状態の変更**: 閲覧権限への変更、失効、共有鍵の世代変更時は切り替え前に編集中のページを旧保管庫の暗号化 outbox へ保存します。切り替え時点で端末保存に失敗していたステージ済み編集も、閲覧権限や共有鍵受領待ちへの移行後であれば当時の検証済み鍵世代でローカル outbox への保存を再試行でき、完了後に確定済み閲覧表示へ移行します。失効時は保存できなくてもアクセスを終了し、未保存内容の破棄を通知します。閲覧のみ・鍵受領待ち・失効中は送信しません。添付参照は暗号文の保存前後で保管庫・権限・鍵世代・対象ページを確認し、途中で変わった場合は挿入しません。本文への挿入前に確定した添付暗号文は残る場合があります。

### CRDT スナップショット・圧縮・階層投影

- **CRDT 形式**: 復号した Item 内の任意フィールド `crdt: {v:2, base, state}` に Yjs V2 状態を deflate 圧縮 + base64url で保持します（旧 `v:1` および非圧縮ペイロードとの相互読み込み・マージ互換を維持）。`base` は新規ページ ID、旧ページでは移行元リビジョン ID とし、旧データの初期操作とブロック ID を決定論的に生成して 2 端末同時移行での本文二重化を防ぎます。`prepareBody` では `Y.Map("page")` 上の重複 `blocks` を削除し、本文は BlockNote の `Y.XmlFragment`、メタデータは `Y.Map` で変更欄のみを書き込みます。遠隔変更はエディタへ直接適用してブロック全体置換による編集上書きを防ぎます。削除済みフラグはオフライン編集で解除しません。
- **共有ページのコメント**: ページ自体をアンカーとし、同じ Y.Doc の `Y.Map("comments")` にスレッド ID ごとの解決状態と投稿列（`Y.Array`）を保持します。本文の置き換えやブロック削除後も一覧に残り、並行した返信は統合されます。スレッドを削除すると未受信の返信が届いても復活しません。投稿本文（最大 4,000 文字）・投稿者 ID・日時はページとともに現行共有鍵で暗号化し、ページの outbox・履歴鍵復号・同期を利用します。ページ一覧や本文から作る複製には含めません。削除前の暗号化履歴はページの保持規則に従います。
- **構造化変更提案（Suggestion Mode）**: 提案の挿入・削除は `Y.XmlFragment("body")` テキストノードの `suggestion` スタイルマーク（`insert|delete:<id>:<author>:<createdAt>`）として保持し、通常の Yjs マージでオフライン競合を含めて収束させます。提案の作成・承認・却下は編集権限者（Owner / Editor）のみに許可し、閲覧者（Viewer）は閲覧のみ可能です。外部共有スナップショット（`shareBlocks`）と Markdown 書き出し（`pageMarkdown`）では未承認の挿入・提案マーク・作成者 UUID を除去します。
- **ページ単位のオフライン利用**: 明示操作で選択購読を変えずに対象 ID の本文ストリームを追いつかせ、閲覧可能な保存版が参照する添付を順に認証して既存の暗号文ストアに保存します。利用可否の確認だけでは通信しません。一覧・競合・受信記録の版が本文より先の場合や未保存の編集がある場合は最新化を要求します。一時的な Y.Doc は参照の抽出後に破棄し、添付は Blob URL を作らず検証後に平文を消去します。全添付の検証後に本文の revision と権限・鍵世代を再照合し、完了フラグは永続化しません。
  - 端末のキャッシュ解放は現在の保管庫に限定し、一覧情報を認証したうえで、確定履歴と本文の一致、未送信変更・競合・未保存編集の有無を削除と同じ IndexedDB トランザクションで再確認します。一覧と履歴は保持し、現在開いているページは除外します。概算には本文と参照添付の暗号文データ長を用います。アップロード済み添付は残すページからの参照がなく、競合や未保存編集、端末内の版の不一致で参照元が不明になるおそれもない場合だけ解放します。
  - 中止時は専用の添付通信を停止し、他の閲覧者が使う通信と通常同期は継続します。取得済み暗号文、履歴、競合、未送信データは残します。失効は取得済みデータの遠隔消去を保証しません。
- **ゴミ箱**: 選択中の保管庫の削除済み本文と、それより新しい認証済み一覧を投影します。新規削除では端末時刻を暗号化した `page.deletedAt` に記録し、再暗号化でも変わり得る更新日時は代用しません。復元には確認した revision（一覧のみの場合は版と一覧暗号文）に対応する、過去鍵を含む鍵束で認証した自己完結スナップショットが必要です。未解決の依存・競合・隔離があれば中止します。
- **復元の保存**: 書き込み可能な利用者の明示操作で、同じ ID と CRDT base 上の削除フラグを解除し、現行鍵で新しい revision として履歴・outbox に原子的に保存します。確認後に届いた再削除は版照合で拒否し、未受信の並行変更は通常の Yjs マージに従います。元親を同じ保管庫でたどれない場合は最上位に置き、子ページは書き換えません。バックアップはアクセス可能な保管庫の削除済み本文からも添付参照を収集します。
- **自己完結スナップショットと圧縮の設計根拠**:
  - 各暗号化アイテムは単体で復号・検証・復元・競合解決できる自己完結スナップショットとします。増分デルタとチェックポイントの連鎖に依存しないことで、`409` 競合時に追加の履歴取得を必要とせず、オフライン復帰・履歴回収・鍵ローテーション・バックアップ・破損イベント隔離を独立して扱えます。
  - 256 bytes 以上の JSON 平文には暗号化前に透過的な bounded deflate（`[0x00, 0x01]` フレーミング・復号後 4 MiB 上限検証）を適用します（暗号 envelope・外側同期・D1 / DO スキーマ・バックアップ互換性バージョンは不変）。展開は AES-GCM と AAD の検証成功後に限定し、ストリーミング展開上限を適用します。保存前に実暗号文サイズ上限への適合を確認し、一時平文バイト列は処理終了時にゼロ化します。暗号文長は秘匿対象外ですが、圧縮オラクルを形成する入力構造を避けます。
  - 増分方式の再評価は、現行圧縮後もサイズ・帯域・保存コストが実測上のボトルネックとなった場合に限り、欠落・破損・回収・競合・鍵世代・復元の安全性を含めて設計します。
- **循環・欠損親の決定的投影**: 独立したページの `parentId` 同時移動は Yjs のみでは木構造を保証しないため、復号後のアプリ用一覧では循環中の最小 ID ページと存在しない親を参照するページをルートへ投影します。同一ページ集合であれば到着順に依存せず同一の木構造へ収束し、表示・編集を維持します。暗号化された元の `parentId` と CRDT 履歴は破棄しません（サーバー / D1 は平文の親子関係を読めないため DB 制約での検証は行いません）。

## 添付と PWA

- **添付ファイル**: ファイルごとに新しい 256-bit 鍵を生成して VMK でラップし、暗号文のみを IndexedDB と R2 へ保存します（添付 ID・Vault ID・鍵バージョン・用途を AAD に束縛）。ファイル名と参照はメモの暗号化ブロック内に保持します。R2 は所有者名前空間（`ownerId/attachmentId[/keyVersion]/<試行UUID>`）と条件付き書き込みでアクセス・上書きを制限し、D1 `attachments` に登録済みの `objectKey` で参照します。表示時はメモリ内の Blob URL へ変換し、エディタ破棄時に revoke します。HTML / SVG を自動実行する表示は行いません。
- **PWA**: ビルド時に HTML へ世代メタタグ（`<meta name="veylo-generation" content="<16桁hex>">`）を刻印し、コンテンツハッシュ付きアセット一覧・SHA-256 ダイジェスト・期待するインラインスクリプトハッシュを組み込んだ `sw.js` を生成します。Service Worker は一時キャッシュ（`veylo-shell-staging-*`）で全資産と HTML の世代整合性・HTTP 状態・Content-Type（JS/CSS 等への `text/html` 誤配信拒否を含む）・ハッシュを検証した後に `/` を末尾に書き込んで確定し、不完全な install は有効化しません。Service Worker がキャッシュするのは公開 HTML シェルと静的アセットのみで、`/api`、`/device-approval`、`/sw.js` は汎用キャッシュフォールバック対象外とし、復号済みデータも保存しません。公開静的ファイルに限定して `ignoreVary` を使用し、モジュールリクエストの Origin によるオフラインキャッシュ不一致を防ぎます。更新時は無条件の `skipWaiting()` や強制リロードを行わず、待機通知（`useAppUpdate` / `AppUpdateBanner`）から未保存編集のフラッシュ・保存確認・このタブのみのロック解放を経て切り替えます。未保存または保存失敗がある間は再起動を延期し、既存タブが参照する旧世代キャッシュはクライアント応答・`waiting` 保護・上限（未応答互換保護最大 3 世代、全体上限 6 世代）付きで保持します。新 HTML と旧 controller の不一致時は、待機中 SW の世代がドキュメント世代と一致する場合のみリロードなしで controller を整合します。承認リンクの早期除去と旧配布世代の保証範囲は [SECURITY.md](SECURITY.md) を参照してください。

## Markdown・Obsidian・Notion インポート

- `ui/settings/notion-import.client` はファイル選択・プレビュー・実行を扱い、画面を開いたときのみ遅延ロードします。
- `application/notion-import/notion-import.client` はブラウザ内で `fflate` による制限付き ZIP 展開、BlockNote 標準 Markdown パーサーによる変換、CSV の表変換を行います。同名ページのない中間フォルダもページ数の上限内で作成し、相対パスと Notion ページ ID から内部リンクを解決します。本文から参照されないファイルは別ページに保持します。Markdown のブロック数式（`$$...$$`）は `math` ブロック、インライン数式（`$...$`、金額表記やコード内・エスケープ済み `\$` を除外）は `inlineMath` へ変換します。数式描画用の `temml` は初回描画時にのみ動的 import し、数式を含まないページでは読み込まず、PWA precache によりオフライン表示を維持します。旧クライアントのスキーマ（`math` / `inlineMath` 非対応）は `yXmlFragmentToBlocks` が未知ノードを除外するため、`loadPage` の厳格一致検査で拒否して無音上書きによる数式消失を防ぎます。
- Obsidian の Wiki リンクは相対パス、ZIP 直下のパス、一意なファイル名または Vault 内パスから解決します。不明・曖昧な参照は本文に残し、プレビューに警告します。コード内は変換しません。
- Markdown 書き出しは明示確認後に選択ページの BlockNote スキーマで読み取った本文を変換します。単一ページ（「このページのみ」）、子孫を含む階層（「このページとすべての子ページ」）、および「ワークスペース全体」から範囲を選択できます。単一ページで添付がない場合のみ `.md`、それ以外は ZIP にし、添付は連番付きの安全な相対パスで重複参照を共有します。
- オフライン閲覧と同じ認可・鍵世代の照合に選択ページの一致を加え、本文と添付は既存の認証付き取得を利用します。変更・失効の検知やキャンセルで出力を中止し、取得済み暗号文は維持します。平文を通信・ログ・分析・IndexedDB・Service Worker キャッシュに渡さず、作業用バイト列は終了時に消去し、ダウンロード用 Blob URL は開始後のタイマーまたはロック時に解放します。保存済みファイルは管理外です。
- `vault.client.importNotion` は既存の書き込み列に参加し、添付の新しい暗号 ID をページ内参照へ反映してから全ページを検証・暗号化します。IndexedDB の `items` / `revisions` / `queue` / `attachments` を単一トランザクションで追加し、失敗時はすべてロールバックします。既存アイテムは上書きしません。取り込み中に鍵世代が変わった場合は保存を中止し、ロック後に平文を UI へ戻しません。成功後は通常の outbox 同期を利用します（SSR・Server Functions・専用サーバー API は不使用）。
- ユーザーメンション（`member-mention.client`）は既存の `pageMention` の `pageId` に `member:<workspace UUID>:<user UUID>` を、`fallbackTitle` に固定の `@メンバー` を格納します。通常のページ UUID と交差せず、リンク・バックリンクを生成しません。旧クライアントでも既知のインライン要素として保持でき、無効なページ ID として固定ラベルを表示します。プロフィール更新では CRDT を変更しません。
- ページリンクは `#page=<UUID>`（クリックでエディタ内移動）、構造化メンションは `pageMention`（UUID 正本 + `fallbackTitle`、HTML 出力 `<a href="#page=<UUID>" data-page-mention="true">`・Markdown 出力 `[タイトル](#page=<UUID>)` との相互変換に対応し、インポート時に解決不能な `#page=<UUID>` は警告のうえ自己参照化せずテキストへ安全に降格）、添付リンクは `#file=<UUID>`（クライアント復号 Blob のダウンロード）、本文画像は既存の `veylo-file:` 参照へ変換します。バックリンクは解除中メモリの認可済み・復号済みローカル本文のみから導出し、本文未取得（`uncachedPages`）の全件復号や平文インデックスの永続化は行いません。タイトル・元ファイル名・親子関係・リンク構造はメモ本文とともに暗号化します。

## ページ階層・並び順とサイドバー

- **ユーザー定義テンプレート**: 選択ページを独立したルートページとして保存し、暗号化する Item と一覧メタデータにのみ `template: true` を含めます。フラグのない既存ページは通常のページです。テンプレートは「すべてのページ」と専用一覧から開け、編集・ゴミ箱・同期・バックアップは通常ページと共通です。テンプレートの保存時と利用時はページ複製と同様に新しい UUID と Y.Doc を発行し、タイトルはそのまま、ロックとお気に入りは解除します。利用時は本文を取得してからフラグのないルートページを作成します。
- **ページ複製**: 書き込み可能なワークスペースで、保存を完了したページの本文・タグ・アイコンを同じ親の末尾に複製します。ページ内の複製ボタンでは実行前に確認し、「このページの子ページにする」を選ぶと元ページの子の末尾に追加します。タイトルは末尾の「のコピー」を含めて 300 UTF-16 コード単位以内に収めます。新しい UUID と Y.Doc で通常の暗号化保存・同期を行い、子ページ・履歴・ロック・お気に入りは引き継ぎません。添付はページとは独立して保管庫に保存されるため、同一保管庫内で暗号化済み添付への参照を再利用し、再アップロードしません。
- **並び順（`order`）**: 暗号化 Item 本文内の有限数とし、旧データでは `0` を既定値とします。親ごとに `order` と ID で順序を決定し、深さ優先で子ページを親の直後に表示します。欠けた親や循環があってもページを重複・消失させず一覧に残します。
- **並べ替えの最適化と原子性**: 通常の並べ替えは隣接順位の中間値を用いて 1 ページのみ更新し、同順位や浮動小数点精度不足の場合のみ兄弟の順位を振り直します。複数ページ更新も暗号化完了後に単一の IndexedDB トランザクションで保存します（DB スキーマと同期プロトコルは変更不要）。並べ替えは同一階層内に限定し、親の変更は「親ページ」欄で行います。展開状態は画面内状態とし、検索・タグ・お気に入り絞り込み中は折りたたみを適用しません。内部リンク等で選択ページが変わると祖先を展開します。
- **サイドバー**: サイドバーは上部のヘッダー・検索領域と下部の設定・ロック・テーマ操作を固定し、中央のナビゲーション・テンプレート・タグ絞り込み・ページ一覧・追加操作をまとめてスクロールします（ページ一覧自体は独立スクロール領域にしない）。`scrollbar-gutter: stable` でスクロールバー有無による横ずれを防ぎます。幅変更は Ariakit `Separator` を用いたリサイズハンドルで 200px 〜 画面幅 45% の範囲で調整・`localStorage` 保存します（モバイルはドロワーメニュー）。

## 性能と運用上の前提

- 解除後の本文復号とエディタの並列ロード、450ms の入力集約、暗号文の未送信集約、100 件の差分ページングで不要な処理を抑えます。検索インデックスは平文で永続化しません。
- 画像は各 5 MB 以内、アイテム暗号文は約 1 MB 以内（D1 制限への余裕）とします。
- ローカルのタイトル検索・outbox 抽出は小規模な個人用保管庫を想定しています。CRDT 履歴は暗号化スナップショットに含まれるため、長期編集でページ上限に近づく場合はページを分割してください。検索ワーカー・分散キュー・全文検索サーバーは導入していません。

## メモ専用化と旧データ互換

- 現行 Item はメモ専用であり、旧パスワード管理機能（サービス名・ユーザー名・管理対象パスワード・URL・専用メモ・パスワード生成）は廃止しています。新規鍵束は `notes` Vault 1 つのみです。
- 旧形式の 2 つの Vault とラップ済み鍵は、メモの復号と既存データのバックアップのために受け付けます。旧パスワード用暗号文は消去せず、表示・編集・新規同期要求の対象外とします。サーバーも `notes` 以外への更新と添付アップロードを拒否します。既存 SQLite の `text` 列や暗号形式は変更せず、破壊的なマイグレーションは行いません。

## ゴミ箱の完全削除と添付回収

- **削除の単位**　確認した削除版だけを対象とし、子ページは変更しません。端末専用保管庫は未同期の本文・履歴・送信待ちを単一トランザクションで消去します。クラウドではオンラインの所有者が同期後に削除版を認証し、空の本文と一覧を持つ最終版を通常の `POST /api/sync` で送ります。一括操作はページごとに確定し、途中失敗時は残ったページを再表示します。
- **履歴と端末**　`navigation.purged: true` を本文・一覧両方の AAD に追加します。従来版では AAD を変更しません。D1 は所有者・現行鍵・セッション・直前の削除状態・基準版を追記時に照合し、以降の同一 ID への追記を拒否します。一覧ストリームにも最終版の空の本文を配信し、認証後にゴミ箱から除外して端末履歴を最終版に置換します。競合する未送信版は暗号文のまま `purged-draft:` に退避して再送しません。旧クライアントは新しい AAD を検証できないため更新が必要です。追記専用の暗号文、過去鍵、取得済みの端末コピーやバックアップは残り、暗号学的な消去は保証しません。
- **参照の判定**　個人メモの完全削除後、端末は先頭から同期履歴をページ分割で読み、カーソルの前進、ページ版の連続性、本文の認証と ID を確認します。完全削除したページの各版に現れた添付 ID から、残存ページの全版（ゴミ箱と端末内の未確定履歴を含む）の参照を除きます。競合・送信待ち・退避下書き・未保存編集・検証失敗時は回収を見送ります。共有保管庫と複数承認端末の保管庫では、他端末の未送信参照を判定できないため回収しません。
- **回収の確定**　`POST /api/trash/gc` は保管庫 ID、走査済みの個人同期カーソル、最大 50 件の候補 ID を受け取ります。E2EE により参照判定は所有者の正規クライアントを信頼します。サーバーは本文を復号できず、所有者による虚偽申告は防げません。D1 は現行セッション・所有者・承認端末数・カーソル・完全削除記録・登録先を照合し、`attachment_retirements` への退避と登録解除を一括確定します。ID の再登録を拒否し、保存した試行キーだけを R2 から削除します。失敗時は定期処理で再試行し、確定前の中断は次回の完全削除時に再走査します。過去のバックアップから完全削除済み ID を再公開することはできません。回収済み添付はバックアップ自身が保持する暗号文に依存します。
