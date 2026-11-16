# 完了済みコード監査の最終レビュー

2026年11月16日に `docs/CODE_AUDIT_done.md` の全21件を再確認した。対象は `126692d`、アプリバージョンは `0.1.44`。個人利用・少人数での共有を前提に、各修正の実装、呼び出し元、保存・通信・失敗経路、回帰テストを照合した。

確認した範囲では全21件の修正が成立しており、追加修正が必要な問題は見つからなかった。今回の変更はこのレビュー記録のみで、アプリコード・依存関係・リリース番号は変更していない。作業開始時点の未コミットの監査文書2件も変更していない。

## 項目別の確認

| 番号 | 判定 | 実装と確認した動作 | 主な検証先 |
| --- | --- | --- | --- |
| 1 | 解決 | 鍵束と初期ページを同じトランザクションで保存する。4種類の書き込み失敗で全件が取り消され、復旧キーの再取得と編集ロックの再取得ができる | [保管庫テスト](../tests/vault.test.ts) |
| 2 | 解決 | クラウド登録済み保管庫のパスワード変更・復旧キーによる変更・鍵更新は、ログイン・承認・オンライン接続が必要。未登録のローカル保管庫は変更できる | [認証テスト](../apps/web/src/application/vault-auth.test.ts) |
| 3 | 解決 | 鍵束と管理番号を同一トランザクションで保存する。保存失敗時は両方が旧値に戻り、次の同期でクラウドの変更を取り込める | [認証テスト](../apps/web/src/application/vault-auth.test.ts) |
| 4 | 解決 | 共有名の復号失敗を当該ワークスペースに限定する。認証済みのキャッシュ名を維持し、キャッシュがなければ代替名で個人保管庫を開く | [保管庫テスト](../tests/vault.test.ts)、[暗号テスト](../packages/crypto/src/workspace.test.ts) |
| 5 | 解決 | 最後の共有メモを読み込めなければ個人ワークスペースへ戻る。破損した暗号文は保存したまま、個人側も失敗した場合は復号済み状態を消してロックする | [保管庫テスト](../tests/vault.test.ts) |
| 6 | 解決 | UUID未指定時は一覧APIで名前を検索し、完全一致とページ送りを確認してから既存DBを再利用する。指定UUIDの不在・API障害では新規作成へ進まない | [デプロイテスト](../scripts/deploy.test.ts) |
| 7 | 解決 | 現在のワークスペースと送信待ちのあるワークスペースを同期し、未同期件数は全体を数える。添付を先に送り、失敗時はキューを保持する | [保管庫テスト](../tests/vault.test.ts) |
| 8 | 解決 | バックアップの添付1,000件制限を撤廃。異なる暗号化添付1,001件の書き出し・検証・復元に成功し、各添付の検証と全体64MB制限は維持する | [バックアップテスト](../apps/web/src/application/backup.test.ts)、[形式テスト](../packages/shared/src/shared.test.ts) |
| 9 | 解決 | 鍵更新後の同期失敗でも、ページ文書・WebSocket・保存待ち状態を消す。保存済みの新しい鍵で再解除できる | [認証テスト](../apps/web/src/application/vault-auth.test.ts) |
| 10 | 解決 | HTTP・WebSocketの障害ログを固定コードに限定し、本番の自動ログ・トレース収集を無効化する。D1障害注入でも秘密値を出力しない | [APIテスト](../apps/api/src/api.test.ts)、[WebSocketテスト](../scripts/page-room.test.ts)、[実行環境テスト](../scripts/worker-runtime.test.ts) |
| 11 | 解決 | 個人同期の内側の検索にも所有者条件を入れる。実D1の3種類の取得SQLで所有者・保管庫の索引が使われ、`SCAN i` がない | [DBテスト](../packages/db/src/db.test.ts) |
| 12 | 解決 | `RATE_LIMITED` は60秒後に再接続する。`SESSION_EXPIRED` だけを認証切れとして通知し、未応答の変更は再送できる | [ページ接続テスト](../apps/web/src/application/page-socket.test.ts)、[WebSocketテスト](../scripts/page-room.test.ts) |
| 13 | 解決 | 通信ごとに30秒の期限を設定し、呼び出し元の中止も維持する。ヘッダー待ち・本文待ち・安全確認後の再送で期限が働き、同期失敗後に再試行・ログアウトできる | [APIクライアントテスト](../packages/api-client/src/api-client.test.ts)、[認証テスト](../apps/web/src/application/vault-auth.test.ts) |
| 14 | 解決 | 毎時の実行設定とWorkerの `scheduled` を接続する。期限以下の認証要求・セッション・招待だけを削除し、有効行・端末・鍵・メモ履歴を保持する | [DBテスト](../packages/db/src/db.test.ts)、[APIテスト](../apps/api/src/api.test.ts)、[Worker入口テスト](../apps/web/src/server.test.ts) |
| 15 | 解決 | 同期済みの版番号、ローカルの保存順序を優先する。時計の逆行、同時刻、同期中の追加保存、旧形式の送信待ちでも順序を維持する | [保管庫テスト](../tests/vault.test.ts)、[保存テスト](../packages/storage/src/storage.test.ts)、[同期テスト](../packages/sync/src/sync.test.ts) |
| 16 | 解決 | 本文の文字列を表示順に抽出する。装飾・リンクをまたぐ語句、入れ子、表、表示される添付名・説明を検索し、内部項目名やURLを除外する | [画面テスト](../apps/web/src/ui/ui.test.ts) |
| 17 | 解決 | Playwrightが既存サーバーを再利用せず、新しいサーバーで動く。表示テスト7件を含めて検証する | [Playwright設定](../playwright.config.ts)、[表示E2E](../tests/e2e/editor-style.spec.ts) |
| 18 | 解決 | 基準値を下げず、全体・ファイル別のカバレッジ条件を満たす | [カバレッジ設定](../vite.config.ts) |
| 19 | 解決 | 現行コードに96対象が一致する。事前検査の失敗ではソースや結果を変更せず、実行中の変更検知・終了時の復元を行う | [変異テスト](../scripts/mutation-test.ts)、[事前検査テスト](../scripts/mutation-test.test.ts) |
| 20 | 解決 | サイドバーと設定画面がルートの `package.json` のバージョンを参照する | [画面テスト](../apps/web/src/ui/ui.test.ts)、[サイドバー](../apps/web/src/ui/sidebar.client.tsx) |
| 21 | 解決 | `/api` と `/api/` 配下をService Workerから除外する。クエリ付きの `/api` も本番プレビューで確認する | [PWA E2E](../tests/e2e/pwa.spec.ts) |

問題6の検索方法は [Cloudflare D1一覧API](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/list/)、問題14の実行方法は [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) と [scheduledハンドラー](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/) の公式仕様にも照合した。

## 実行結果

| 検証 | 結果 |
| --- | --- |
| `bun run typecheck` | 成功、98ファイル |
| `bun run lint` | 成功 |
| `bun run test:deploy` | 25件成功。名前検索・完全一致・ページ送り・既存UUID・障害時の停止を含む |
| `bun run test:cloudflare` | 18件成功。実workerd・D1・R2・WebSocketを含む |
| `bun run test:coverage` | 26ファイル・536件成功。全体と個別の基準を達成 |
| `bun test scripts/mutation-test.test.ts` | 2件成功 |
| `bun run test:e2e` と `--last-failed` | 合計30件成功。初回28件成功、DB準備前に失敗した2件は準備後の再実行で成功。PWA専用2件は別コマンドで実行 |
| `bun run build`（`test:pwa`内） | client・Worker・公開HTMLシェルの生成に成功 |
| `bun run test:pwa` | 本番プレビューの2件成功。CSP、API境界、オフライン再読込・編集・Notion取り込みを含む |
| `bun run test:mutation` | 96件完走。92件検出・等価4件・見逃し0件・実行エラー0件・タイムアウト0件。復元後の通常テスト536件も成功 |

カバレッジは文87.69%、分岐84.04%、関数83.78%、行88.69%。全体の分岐基準84%との差は0.04ポイントであり、今後の変更でもコマンド全体の合否を確認する必要がある。

変異テストの等価4件は、保存時の不変条件、直後の暗号文全体の比較、同期入口での端末承認チェックにより、変更しても実際の動作が変わらないもの。生の検出率は95.83%、等価変異を除く検出率は100%。ソース復元後の全テスト成功も確認した。

テスト基盤のCloudflare設定保存先は、書き込み可能な一時ディレクトリを `XDG_CONFIG_HOME` で指定した。新規worktreeのE2Eでは、READMEにある `bun run db:migrate` でローカルDBを準備した。準備前のDBエラーは最終的なアプリの不具合判定とは分け、準備後に失敗した2件を再検証して成功を確認した。

## 残る制限と未検証範囲

元の監査にある運用上の制限は継続する。共有メンバーの削除・脱退・共有鍵更新、履歴と孤立添付の整理、バックアップの64MB・メモ10,000件上限、保存前の強制終了、悪意ある配信元と初回端末への履歴巻き戻しへの限界は、この21件の解決では変更しない。順序情報がない既存の履歴には日時によるフォールバックが残る。

本番Cloudflareへの公開・本番データを使った検証、実機のパスキー、Safari・Firefox、長時間・大規模負荷、依存ライブラリの網羅的監査、暗号設計の第三者監査は実施していない。
