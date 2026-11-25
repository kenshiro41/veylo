# Veylo

メモのための、ブラウザ内で暗号化するローカルファーストのワークスペース。TanStack Start / React 19 / Astryx / BlockNote と Hono を、一つの Cloudflare Worker として動かします。

**Bun 1.4.3 以上**と、Cloudflare CLI / Vite plugin がサポートする **Node.js LTS（22.18.0 以上）** が必要です。型チェック・テスト・運用スクリプトは Bun、cf と Vite は Node.js で実行します。本番サーバーの実行環境は Cloudflare workerd、暗号処理の実行環境はブラウザです。

型チェックは Bun 内蔵の `bun check` を使い、`typescript` パッケージのインストールは不要です。エディタはエディタ側の TypeScript を使用します。

## 起動

cf と Vite plugin 2.0 を使用します。従来のローカル状態ディレクトリを削除せず、必要な場合はバックアップしてから `.cloudflare/state` への移行を確認してください。

```sh
cd /home/ken41/veylo
bun install --frozen-lockfile
bun run db:migrate
bun run dev
```

<http://localhost:4317> を開いて「新しく始める」を選びます。同期する場合は復旧キーを保管し、パスキーを登録して解除を確認します。パスキー解除を設定した後は、承認済み端末でパスキーを1回確認するとログインと保管庫の解除が完了します。この端末だけで使う場合は12文字以上のマスターパスワードを設定します。ローカル保管庫はアカウントなしでオフラインでも利用できます。

新しい端末ではパスキーでログインし、表示された承認リンクを自分の承認済み端末で開いて対象を確認します。承認すると新端末で自動的に続行します。「アカウントと端末」では既存ユーザーのパスキー解除への移行や予備のパスキーの登録・失効ができます。復旧キーは保存済みの保管庫や暗号化バックアップを開くために使います。[認証・保管庫・復旧手順](docs/AUTHENTICATION.md)

「セッションを終了」はこのブラウザのログインを終了します。「すべてのセッションを終了」はパスキーで再認証し、全端末のログインを終了します。どちらも端末の承認を保持し、同じブラウザからパスキーで再ログインできます。端末の「失効」は承認も取り消すため、再ログイン時は新しい承認待ち端末になります。復帰不能を防ぐため、最後の承認済み端末は失効できません。先に別の端末を承認してください。承認待ちの端末でもセッションを終了してログインをやり直せます。セッションが失効した場合も、ローカルの保管庫や未同期データを保持して再ログインを案内します。

クラウドへの接続には Cloudflare Turnstile の安全確認も必要です。サーバーがトークンの成功・ホスト名・用途を検証し、1時間有効な署名付き HttpOnly Cookie を発行します。パスキー登録・ログイン・同期・添付・ワークスペース操作と WebSocket は、この確認に加えて既存のセッション・端末承認を適用します。期限切れの WebSocket は送受信を停止し、再確認後に再接続します。ログアウト時にも確認 Cookie を削除します。未検証・改ざん・期限切れ・設定欠落・検証サービスの障害時はクラウド操作を許可しません。ローカル保管庫の解除・編集はオフラインでも利用できます。

Turnstile はボット判定を追加する仕組みで、すべての自動化・攻撃の遮断や盗まれた Cookie の悪用防止を保証しません。既存のパスキー・端末承認・Origin 検証・レート制限も引き続き必要です。

## 操作

- メモ: 新規ページ、親ページ、見出し・段落・各種リスト・コード・テーブル、ドラッグ操作、Markdown ショートカット、画像 / 添付（各5MB以下）、450ms 後の自動保存、全文検索、タグ、お気に入り、変更履歴。
- 保管庫: 5分の無操作ロック、手動ロック、ローカル保管庫のマスターパスワード変更、復旧キーによる解除、VMK ローテーション。
- 同期: ページごとの Yjs CRDT と Durable Objects / WebSocket、暗号文の outbox、再接続・冪等再送、削除同期。開いている同じページの同時編集は自動統合し、ほかのページの取得には30秒ごと / 再接続 / 手動の差分同期も使います。
- バックアップ: 現在の全アイテム（削除状態を含む）と添付を暗号化形式で書き出し、マニフェスト認証後に復元。参照されている未取得の添付はオンラインで取得・検証してから書き出します。最大64MB。変更履歴の全世代はバックアップに含めません。復元は既存のアイテムを上書きせず、同一保管庫に不足するアイテムを追加します。
- PWA: 本番ビルドで有効。アプリのコードと公開シェルをキャッシュし、オフラインで再読み込み・解除・編集できます。API 応答はキャッシュしません。端末で未取得の添付はオンラインで一度開く必要があります。
- サイドバー: 右端をドラッグして幅を変更できます。境界にフォーカスすると矢印キー・Home・Endでも調整でき、幅はブラウザ内に保存されます。上部をまとめてスクロールし、タグと下部の設定・ロック操作は固定します。
- ページ一覧: 親の直下に子をまとめ、字下げ・ガイド線・開閉ボタンで階層を表示します。同じ階層のページはドラッグ、またはAlt＋↑↓で並べ替えできます。子ページは親と一緒に移動します。並び順は暗号化して保存・同期し、ページを編集しても変わりません。

パスワード管理機能は廃止しました。新しい保管庫はメモ専用です。既存の暗号化データと鍵は消去せず、旧保管庫やバックアップのメモを読み込めます。旧パスワード用データは一覧表示・編集・新規同期せず、暗号化バックアップには保持します。現行の保管庫方式と復旧キーで保護します。

## ワークスペースの設定・参加

サイドバー上部の選択欄でワークスペースを切り替え、その横の設定ボタン（または「設定とセキュリティ → ワークスペース」）から名前の変更・新規作成・招待・参加を操作できます。既存のメモは個人ワークスペースに引き継がれます。個人ワークスペースは自分専用で、名前を変更できます。

追加ワークスペースの作成・招待・参加には、オンライン接続とパスキーでのログイン・端末承認が必要です。所有者はワークスペース設定で「閲覧のみ」または「編集可」を選び、7日間有効・1回限りの招待リンクを発行できます。新規発行時の初期値は「閲覧のみ」です。受け取った人はリンクを開き、保管庫を解除して「ワークスペースに参加」を押します。設定の参加欄には招待リンクと従来の招待コードを入力できます。

所有者は「メンバーの権限」から参加後も変更できます。対象者はアカウントIDで照合します。「閲覧のみ」でもメモ・履歴・添付を閲覧できます。「編集可」ではページの作成・変更・削除や添付の追加もできます。追加前から参加していたメンバーと発行済みの招待には「編集可」が引き継がれます。

名前とメモはワークスペースごとの鍵で暗号化されます。未使用の招待リンクを入手した人は、承認済み端末から参加できるため、招待したい相手だけに送ってください。リンクに含まれる復号用の秘密はブラウザ内で使用します。「編集可」のメンバーは端末に取得したメモをオフラインでも編集できます。閲覧のみに変更された場合、未送信の編集は端末内に保持され、編集可に戻るまで送信が保留されます。バックアップには端末にある全ワークスペースのメモ・添付・暗号化した鍵を含みます。個人保管庫の鍵をローテーションしても共有ワークスペースの鍵は変わりません。

所有者は設定画面の「全員への共有を停止して鍵を更新」で、自分以外の全参加者と未使用の招待を一括で失効できます。オンライン接続とパスキー再認証が必要です。今後の編集には新しい共有鍵を使い、失効した参加者の同期・添付・WebSocketアクセスを拒否します。必要な相手には新しい招待リンクを発行してください。個別削除・脱退の操作はありません。取得済みの平文や過去の鍵・暗号文を回収することはできません。

更新を反映する際は同期する全ブラウザを再読み込みしてください。鍵の更新後、承認済みの別端末は最新の鍵束を取得して一度ロックし、再解除後に未送信の編集・添付を現行の鍵で再暗号化して送信します。失効した参加者の未送信編集は端末内に保持しますが送信しません。既存の履歴とアップロード済み添付は過去の鍵で読み取れます。共有鍵の更新は1ワークスペースにつき100回までです。

この修正を既存環境に反映する際は、ローカルでは `bun run db:migrate` で `0002_workspaces.sql` を適用してください。本番は `bun run deploy` がアプリの公開前に自動適用します。

## Notionからインポート

1. Notionのページの「… → エクスポート」で **Markdown & CSV** を選択し、サブページとそのフォルダーを含めて書き出します。ワークスペース全体のエクスポートも同形式で取り込めます。[Notionの公式手順](https://www.notion.com/help/export-your-content)
2. Veyloの保管庫を解除し、「設定とセキュリティ → データとバックアップ → Notionからインポート」を開きます。ページ一覧の追加ボタンの横からも開けます。
3. ZIPを解凍せず選択し、ページ数・添付数と注意事項を確認して「インポート」を押します。取り込んだページが開き、そのまま編集できます。単独のUTF-8 Markdown / CSVにも対応します。

タイトル、本文の標準的なブロック、フォルダーに基づく親子関係、エクスポート内のページ間リンク、画像・ファイルを取り込みます。NotionのページURLも、同じエクスポートに対応するページがあれば内部リンクに変換します。CSVは編集可能な通常の表になります。本文から参照されない同梱ファイルは「その他の添付ファイル」ページにまとめます。

解析・変換・暗号化はブラウザ内で行い、平文のZIPや本文をサーバーへアップロードしません。検証と暗号化がすべて成功した後、ページ・添付・同期キューを一つのIndexedDBトランザクションで保存します。既存ページは上書きしません。同じエクスポートを再度取り込むとコピーが追加されます。

入力ZIPと展開処理の累計は各64MB、各添付は5MB、Markdown / CSVは各512KB、取り込みページ・添付は各1000件、ZIP内のエントリーは5000件までです。CSVは100列・50000セルまで。変換後のページには既存の暗号文サイズ制限も適用します。Notion固有のデータベースのビュー・数式・リレーション、コメント、履歴、装飾や複雑なレイアウトの完全再現は対象外です。外部メディアは取得せずリンクに変換し、欠けた参照は取り込み前に表示します。HTML / PDF形式のエクスポートは対応していません。

## 確認コマンド

```sh
bun --bun node_modules/@playwright/test/cli.js install chromium
bun run typecheck
bun run lint
bun run lint:types
bun run test:deploy
bun run test:cloudflare
bun run test
bun run test:coverage
# 独立して実行（実装を一時的に書き換えてから復元するため、dev / 他のテストと同時実行しない）
bun run test:mutation
# 起動中の dev / preview を終了してから実行
bun run test:e2e
bun run test:pwa
bun run build
bun run deploy:check
bun audit
```

`test` は Vitest Browser Mode を Bun で起動し、実際の Chromium / Web Crypto / IndexedDB で暗号と同期を検証します。Node のワーカープロセスに依存しません。`test:cloudflare` は本番と同じ互換日・フラグで API を workerd に読み込み、実 D1 / SQLite Durable Objects / WebSocket による保存・冪等再送・Hibernation 復帰・端末失効も検証します。`test:e2e` は仮想 WebAuthn 認証器、D1、R2、実 UI を利用します。`test:pwa` は本番ビルドと本番プレビューを使い、オフライン再読み込みを検証します。これらのテストにはローカルポートを開ける環境が必要です。

`test:coverage` は未読込の実装も含めて計測し、`coverage/index.html` と JSON を生成します。`test:mutation` は重要な条件の変異を一つずつ検証し、`mutation-results/summary.json` に検出・生存・等価判定の理由を残します。網羅的なStrykerスコアとは区別しています。[計測範囲・結果・未達成箇所](docs/VERIFICATION.md)

合成データを使った同期・編集・復帰のベースラインは `bun run perf` で取得できます。[PERF-01 計測手順](docs/PERFORMANCE_BASELINE.md)

Vite+ と Cloudflare の Bun 互換処理は [scripts/bun-compat.ts](scripts/bun-compat.ts) に限定しています。Bun 内蔵 undici shim が Miniflare の dispatcher を無視する既知問題を、Miniflare の依存から読み込んだ実 undici で置換します。undici を直接依存として追加せず、Miniflare と同じ実装を使います。アプリの本番コードには含めません。

## バージョンと修正リリース

アプリ全体のバージョンはルートの `package.json` の `version` だけで管理し、`0.1.0` から開始します。各モジュールの `apps/*/package.json` と `packages/*/package.json` には `version` を定義しません。設定画面にはルートの値を参照してアプリ全体のバージョンを表示します。

修正リリースごとに、アプリ全体のパッチ番号を1つ上げます（`0.1.0` → `0.1.1` → `0.1.2`）。同じリリース内での複数の修正は1回の更新にまとめます。

修正リリースでは、リポジトリのルートで次を実行します。

```sh
bun pm version patch --no-git-tag-version
bun install --lockfile-only --ignore-scripts
```

ルートの `package.json` と更新された `bun.lock` を修正と一緒にコミットし、上記の確認コマンドで検証してからビルド・デプロイします。暗号・バックアップ・同期形式や DB スキーマのバージョンは、リリース番号とは別に互換性に基づいて管理します。

## デプロイ

[cloudflare.config.ts](apps/web/cloudflare.config.ts) で開発・本番モードを切り替えます。共通設定とリソース名は [deployment-settings.ts](apps/web/deployment-settings.ts) で管理します。

| 環境 | 設定ファイル                                                 | Worker / D1 / R2                                 | 公開先                    |
| ---- | ------------------------------------------------------------ | ------------------------------------------------ | ------------------------- |
| dev  | `--mode development`   | `veylo-dev` / `veylo-db-dev` / `veylo-files-dev` | `http://localhost:4317`   |
| prod | `--mode prod` | `veylo` / `veylo-db` / `veylo-files`             | `https://veylo.ken41.com` |

`bun run dev` / `bun run build` / `bun run db:migrate` は dev 設定を使い、ローカルの D1 / R2 / Durable Objects で動作します。`bun run deploy` と Cloudflare Workers Builds での本番公開は prod 設定を使います。cf のプロジェクトコマンドでは `bun run cf <コマンド> --mode development` のようにモードを明示してください。D1 のローカル操作には `--local` が必要です。

初回だけ、Cloudflare で R2 を有効化し、同じアカウントに `ken41.com` のアクティブな Zone を用意します。`.env.example` を `.env` にコピーして `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` を入力してください。API トークンは対象アカウントに限定し、「Edit Cloudflare Workers」テンプレートに **D1: Edit / Workers R2 Storage: Edit / Account Settings: Read / Turnstile の編集権限** を追加します。`ken41.com` の Zone にも **Zone: Read / Workers Routes: Edit** を許可してください。ローカル開発には認証情報は不要です。

依存関係を `bun install --frozen-lockfile` で導入した後、初回も更新時も次の一つのコマンドで公開できます。

```sh
bun run deploy
```

設定済みの D1 / R2 を再利用し、未作成なら `veylo-db` / `veylo-files` を作成します。既存環境の D1 ID を `apps/web/deployment-settings.ts` に設定している場合は、その ID を優先します。続いて本番ビルド → 未適用の D1 マイグレーション → Worker / 静的ファイル / Durable Objects の公開を順に実行し、途中で失敗すればそこで停止します。DB 移行後に Worker の公開が失敗した場合、適用済みの DB 移行は残ります。

`bun run deploy` は公開ホスト用の `Veylo` Turnstile ウィジェットも再利用し、なければ作成します。公開キーは生成する `cloudflare.deploy.json` に設定し、秘密キーは権限を制限した一時ファイルから `cf deploy --secrets-file` でコードと同時に登録して、一時ファイルを削除します。秘密キーは Git・公開設定・ブラウザへ含めません。開発設定だけは Cloudflare の公式テストキーを使用します。本番またはローカル以外でテストキーを設定すると API は停止します。ブラウザの CSP は Turnstile のスクリプトと iframe のオリジンだけを追加で許可します。[トークン検証](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)・[テストキー](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)

本番は `https://veylo.ken41.com` です。prod 設定の `routes` にカスタムドメインを指定しており、デプロイ時に Cloudflare が DNS レコードと証明書を管理します。`workers.dev` での公開は無効です。[カスタムドメイン](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

本番の `APP_ORIGIN` は `https://veylo.ken41.com`、Passkey の `RP_ID` は `veylo.ken41.com` です。解決した D1 ID と合わせて、Git 管理外の `apps/web/cloudflare.deploy.json` に出力し、ビルドと CSP 生成にも同じ設定を渡します。TypeScript の元設定は書き換えません。公開後に同じ HTTPS ドメインで Passkey 登録 / ログイン / 新規端末承認を検証してください。公開ドメインを変更すると既存 Passkey は使えなくなります。

`bun run deploy:check` は dev 設定でビルドと dry-run を行い、リモートリソースを変更しません。生成済みの本番設定を使う場合は `VEYLO_DEPLOY_CONFIG="$PWD/apps/web/cloudflare.deploy.json" bun run deploy:check` を実行します。公開時は Cloudflare Vite plugin が生成する Build Output を `cf deploy --prebuilt --mode prod --no-provision` で使用します。D1 移行前にビルドし、同じ成果物を公開します。DB 移行だけを再実行する場合は `VEYLO_DEPLOY_CONFIG="$PWD/apps/web/cloudflare.deploy.json" bun run db:migrate:remote` を使います。

### Cloudflare Workers Builds による CI/CD

CI/CD は Cloudflare 側で実行します。初回デプロイ後、Cloudflare ダッシュボードで **Workers & Pages → veylo → Settings → Builds → Connect** を開き、GitHub の `kenshiro41/veylo` に接続してください。初回のみ Cloudflare Workers & Pages GitHub App を承認し、このリポジトリへのアクセスを許可します。[GitHub 連携の公式手順](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/)

ビルド設定は Cloudflare 側に以下を保存します（Workers Builds の設定はダッシュボードで管理します）。

| 設定                                    | 値                                            |
| --------------------------------------- | --------------------------------------------- |
| Production branch                       | `main`                                        |
| Root directory                          | リポジトリのルート `/`（`apps/web` ではない） |
| Build command                           | `bun install --frozen-lockfile && bun run ci` |
| Deploy command                          | `bun run deploy`                              |
| Preview builds / 非本番ブランチのビルド | 無効                                          |
| API token                               | 初回デプロイと同じ権限のユーザー API トークン |
| Build variable: `CLOUDFLARE_ACCOUNT_ID` | `.env` と同じアカウント ID                    |

Workers Builds がデプロイコマンドに渡す `CLOUDFLARE_API_TOKEN` を使います。自動生成トークンを選ぶ場合は **D1: Edit** を追加してください。ビルド用の認証情報はランタイムの Variables & Secrets へは設定しません。Bun のバージョンはルート `package.json` の `packageManager` を参照します。[ビルド設定](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)・[ビルド環境](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/)

Cloudflare 側の設定を保存し、この変更を main に反映すると、以降は main への push / マージを Cloudflare が検知し、型チェック → lint（通常・型情報付き）→ デプロイ処理のテスト → 実 workerd のテスト → 本番ビルド → D1 移行 → 公開を実行します。検証やビルドが失敗した場合、D1 移行と公開は行いません。ブラウザ / E2E テストは Chromium が必要なため、この CI には含めず、上記の確認コマンドで別途実行します。ビルドログと実行結果は Cloudflare の Builds 画面で確認できます。

同期ルームの `PageRoom` は `PAGES` Durable Object binding と `exports.durableObject({ storage: "sqlite" })` のライフサイクル設定で管理します。既存クラス名と Worker 名を維持します。クラスは Web と同じ Worker から export します。WebSocket は Hibernation API を使用し、暗号化スナップショットと再送履歴は引き続き D1 に永続化します。サーバーでは CRDT を復号・統合しません。ページ状態は本文と一緒に暗号化して IndexedDB / D1 / バックアップへ保存し、解除中のブラウザが統合します。

HTTP 保存は、D1 が成功した時点で ACK を返します。通知は保管庫の Durable Object に直接届けます。通知の欠落は WebSocket の再接続や 60 秒ごとの照合から D1 の履歴を取得して回復します。

旧構成から更新する場合、Cloudflare に登録済みの通知 consumer が残っていても公開できるよう、Worker は旧通知バッチを受領済みにします。旧 consumer の解除が必要な場合は Cloudflare ダッシュボードの Queues から対象の consumer 登録を確認・解除してください。 [Consumer の解除](https://developers.cloudflare.com/queues/reference/how-queues-works/#remove-a-consumer)

既存ページは最初の編集で CRDT 状態を追加します。同じ旧リビジョンから移行した端末同士は統合できます。共通の CRDT 履歴を持たない旧形式との競合では、従来の手動選択を残します。文字列・タグなど同じメタデータ欄の同時変更は Yjs の規則で一つに収束し、本文の文字編集は統合します。古いクライアントは CRDT 状態を保持しないため、同期端末をまとめて更新してください。CRDT の履歴も既存のページ暗号文サイズ上限に含みます。

`nodejs_compat` は Workers の互換 API フラグで、開発用の Node.js ランタイムとは独立した設定です。D1 マイグレーションにはスキーマと同期 / 鍵更新の原子的なトリガーがあります。Drizzle の自動生成に加えて `0001_atomic_events.sql` を必ず適用してください。

### Cloudflare の実行環境と Free プラン

本番は `workerd` + `nodejs_compat`（互換日 `2026-11-10`）です。この互換日では Node.js 互換機能は標準で有効になり、既存の明示フラグもそのまま使用できます。[Node.js 互換 API](https://developers.cloudflare.com/workers/runtime-apis/nodejs/)。Bun と Node.js は開発・ビルド用で、本番リクエストに Bun API / Node.js サーバーは不要です。Argon2id、復号、Notion 解析はブラウザ内で実行します。

公開シェルは TanStack Start の SPA モードで `dist/client/index.html` に事前生成し、Workers Static Assets から配信します。毎回の React SSR は不要です。生成した `_headers` はインラインスクリプトの SHA-256 を許可し、固定 nonce に依存しません。`/api` と `/api/*` は `runWorkerFirst` に指定してあり、ブラウザから直接開いても SPA の HTML へ置き換わりません。`bun run test:pwa` で本番プレビューの CSP・API ルーティング・オフライン再読込みを検証できます。

Free プランにもデプロイできる構成ですが、**全機能が常に無料枠内で動くという保証はありません**。特に Passkey 検証、大きなページ、最大5MBの添付 JSON の検証・変換は、Free の CPU 上限を超える可能性があります。最大サイズを含めた本番運用は Workers Paid を推奨します。ローカルの workerd は本番の CPU 上限を再現しないため、Free を使う場合は公開先で CPU 時間と `exceededCpu` を確認してください。[Workers の制限](https://developers.cloudflare.com/workers/platform/limits/)

| 対象            | Free の主な上限と実装側の対応                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker          | API 等の Worker 呼出しは10万件/日、CPU 10ms/リクエスト、メモリ128MB。画面は静的配信し、同期は最大100件かつ暗号文約1MBまでに分割します（単独で1MBを超える既存イベントは1件で返して進行を保証）。[公式制限](https://developers.cloudflare.com/workers/platform/limits/)                                                                                                                          |
| D1              | 1DB 500MB、全DB合計5GB、読み取り500万行/日、書き込み10万行/日、50クエリ/リクエスト、100パラメータ/SQL、行2MB。履歴鍵の登録は10件ずつの SQL を単一の原子的バッチにまとめます。通常 API 本文は1,100,000バイトまでです。[制限](https://developers.cloudflare.com/d1/platform/limits/)・[料金](https://developers.cloudflare.com/d1/platform/pricing/)                                             |
| Durable Objects | Free で利用できる SQLite 版を `new_sqlite_classes` で作成します。10万リクエスト/日、実行時間13,000 GB-s/日。WebSocket は Hibernation API を使用し、配信先の認可は一度の D1 クエリで確認します。60 秒ごとの照合で認可・履歴・メタデータを確認します。照合時は DO が起動し、D1 読取りと実行時間を消費します。[料金と無料枠](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| R2              | Standard の無料枠は10GB-month、Class A 100万回/月、Class B 1000万回/月。添付 API 本文は Base64 化を含め7,100,000バイトまでです。R2 の有効化が別途必要で、無料枠を超える利用は従量課金です。[料金](https://developers.cloudflare.com/r2/pricing/)                                                                                                                                               |

D1 には現在のアイテムに加えて変更履歴・同期イベントも保存され、各変更で複数行と索引への書込みが発生します。日次上限や保存容量に達するとクラウド操作が失敗するため、Cloudflare 側で利用量を確認してください。ブラウザ内の編集・暗号化バックアップはクラウドの利用枠に依存しません。

## 構成と設計

```text
apps/web          TanStack Start、React、Astryx、BlockNote、Application ユースケース
apps/api          Hono、Passkey、セッション、端末認可、暗号文 API
packages/core     Item、階層ルール、DB 非依存の Repository 契約
packages/crypto   Argon2id、AES-GCM、鍵ラップ、復旧、バックアップ認証
packages/sync     outbox、カーソル、CAS 応答、競合 / 再送制御
packages/storage  暗号文専用 Dexie ストア
packages/api-client 検証付き同期通信
packages/auth     セッショントークン、ハッシュ、有効期間
packages/db       Drizzle スキーマ、D1 Repositories、SQL マイグレーション
packages/shared   暗号 / 同期 / API のバージョン付き Zod スキーマ
```

## 設計・検証ドキュメント

- [アーキテクチャ](docs/ARCHITECTURE.md)、[認証・保管庫・復旧](docs/AUTHENTICATION.md)、[セキュリティ設計](docs/SECURITY.md)、[コーディング規約](docs/CODING_STANDARDS.md)
- [同期状態遷移](docs/SYNC_STATE_MACHINE.md)、[状態所有とキャッシュ境界](docs/STATE_OWNERSHIP.md)、[CRDT同期戦略ADR](docs/ADR_CRDT_SYNC_STRATEGY.md)
- [監視と障害追跡](docs/OBSERVABILITY.md)、[性能計測と過去の比較](docs/PERFORMANCE_BASELINE.md)、[品質検証](docs/VERIFICATION.md)

未完了の改善・不具合は [GitHub Issues](https://github.com/kenshiro41/veylo/issues) で管理します。完了済みの設計判断は現行の仕様書とADRに残し、過去の監査報告・計画・数値の詳細はGit履歴から参照できます。

ブラウザや拡張機能自体の侵害、解除中の端末へのアクセス、既に復号済みの端末からの情報回収は E2EE で防げません。端末失効は以後のサーバーアクセスを止めるもので、オフライン端末から既存データを遠隔消去しません。初回端末での悪意あるサーバーによる完全な履歴巻き戻しを検証する外部チェックポイントはありません。実運用前には独立した暗号 / WebAuthn / 運用のレビューを実施してください。
