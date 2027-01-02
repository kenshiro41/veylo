# Veylo

メモのための、ブラウザ内エンドツーエンド暗号化（E2EE）を備えたローカルファーストのワークスペースです。TanStack Start / React 19 / Ariakit / CSS Modules / BlockNote と Hono を同じ Cloudflare Worker で動かし、Turnstile の表示だけを別オリジンの Worker に分離します。

- **開発・検証ランタイム**: **Bun 1.5.0 以上**（Node.js 不要）。型チェックは Bun 内蔵の `bun check` を使用するため `typescript` パッケージの導入は不要です（エディタはエディタ側の TypeScript を使用）。
- **本番実行環境**: サーバーは Cloudflare `workerd`、暗号処理・復号・Notion 解析はブラウザ内で実行します。

## 起動と初期設定

```sh
bun install --frozen-lockfile
bun run db:migrate
bun run dev
```

同期登録・ログインの安全確認を使う場合は、別の端末で `bun run dev:verification`（`http://127.0.0.1:4318`）も起動します。

<http://localhost:4317> を開いて「新しく始める」を選択します。

- **複数端末で同期する場合**: 復旧キーを保管し、必要に応じてアカウント表示名（任意）を入力してパスキーを登録します。設定後は承認済み端末でパスキーを 1 回確認するだけでログインと保管庫解除が完了します。新しい端末ではパスキーでログインし、承認 QR コードを表示して承認済み端末の端末管理から読み取り、承認・パスキー再認証を行います。新端末で「承認を確認して解除」を押します。カメラが使えない場合は同じ要求の承認リンクを信頼できる方法で承認済み端末に共有します。秘密の共有が難しい場合は「手動で承認する」から双方の承認情報を直接照合できます。「アカウントと端末」から既存ユーザーのパスキー解除移行や予備パスキーの登録・失効を行えます。
- **この端末だけで使う場合**: 256-bit 復旧キーを保管し、必要に応じてアカウント表示名（任意）を入力して PRF 対応パスキーを登録します（マスターパスワード不要）。ローカル保管庫はアカウントなしでオフラインでも利用でき、予備パスキーの追加・失効や復旧キーによる解除に対応しています。後からオンライン時に「パスキーを設定して同期」でクラウド同期を有効化できます。

### ゴミ箱からメモを復元する

サイドバーの「ゴミ箱」で、現在のワークスペースのメモを選び、復元を確認します。閲覧者は復元できません。削除時刻は本文に記録されている場合に表示します。本文がこの端末にあればオフラインでも復元でき、接続後に同期されます。未取得の場合はオンラインで本文を取得してください。

元の親ページが使えない場合は最上位に復元します。削除時に一つ上の階層へ移った子ページは移動しません。ゴミ箱への移動は完全削除ではありません。暗号化された履歴や添付は保持され、他の端末が取得したデータやバックアップも消去されません。

### ログアウト・クラウド同期の停止・端末データ削除の違い

| 操作                   | 動作                                                                                                                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ログアウト             | 未保存の変更を暗号化保存したうえで同期とサーバーログインを終了し、メモリ上の鍵・復号済み本文を破棄して初回画面へ戻ります。暗号化済みローカルデータ・未送信編集・端末承認はアカウント別に保持し、同一ブラウザで別アカウントへの切り替えや再ログイン後の継続同期が可能です。 |
| クラウド同期を停止     | オフライン / ローカルファースト編集を続けたままサーバーログインのみ終了します（端末承認は保持）。                                                                                                                                                                          |
| 全端末の同期を停止     | パスキー再認証により全端末のログインを終了します（端末承認は保持）。                                                                                                                                                                                                       |
| 端末の失効             | 承認も取り消すため再ログイン時は新しい承認待ち端末になります。復帰不能を防ぐため最後の承認済み端末は失効できません（先に別端末を承認してください）。                                                                                                                       |
| この端末のデータを削除 | 対象アカウントを開いた状態で「設定とセキュリティ → データとバックアップ → この端末のデータを削除」を実行します。当該アカウントの暗号化データのみ削除し、他アカウントのデータは保持します。                                                                                 |

**本番ではクラウドアカウントの削除を提供していません。** ログアウトや「この端末のデータを削除」を実行しても、クラウド上のデータは残ります。端末を消去する前に保存・同期を確認し、必要なデータは暗号化バックアップに書き出してください。未同期の変更はクラウドから復元できません。バックアップは同じ保管庫への復元用で、変更履歴の全世代は含みません。

ローカル検証環境の「設定とセキュリティ → データとバックアップ → クラウドアカウントの退会」は合成アカウント専用です。参加先から先に脱退し、所有先の他の参加者と有効な招待がなくなってから、全端末の保存・同期を確認します。所有先の共同編集履歴も消えるため、各共有先を確認して `DELETE` と入力し、パスキーで再認証します。確定すると取り消せず、全端末からのアクセスと閲覧専用リンクが失効します。ログアウト後は同じブラウザで処理状況を確認できます。他端末の未送信編集、端末内のデータ、受領済みのコピー、書き出したバックアップは遠隔消去できません。

承認待ち端末でもクラウド同期の停止やログアウトでログインをやり直せます。セッション失効時もローカル保管庫や未同期データを保持して再ログインを案内します。詳細な認証・復旧手順は [docs/AUTHENTICATION.md](docs/AUTHENTICATION.md) を参照してください。

### Cloudflare Turnstile による安全確認

未認証のパスキー登録・ログイン（`/api/auth/register/*`・`/api/auth/login/*`）、匿名リクエスト（未認証なら直ちに 401 を返す `/api/me`・`/api/session/activity` を除く）、および `/api/turnstile/status` には Cloudflare Turnstile の検証が必要です。サーバーがトークンの成功・ホスト名・用途を検証し、1 時間有効な署名付き HttpOnly Cookie（`veylo_human`）を発行します。ログアウト時にも確認 Cookie を削除します。

- 未検証・改ざん・期限切れ・設定欠落・検証サービス障害時は対象操作を許可しません。
- 検証済みの有効セッションを持つ通常 API・同期・添付・ワークスペース操作・再認証・WebSocket 接続では Turnstile を再要求せず、セッション検証・端末承認・直近 5 分再認証・Origin / CSRF 検証・レート制限で保護します。
- ローカル保管庫の解除・編集はオフラインでも利用できます。
- Turnstile はボット判定を追加する仕組みであり、すべての自動化・攻撃の遮断や盗まれた Cookie の悪用防止を保証しません。

## 主な機能

- **メモ**: 新規ページ、親ページ階層、見出し・段落・各種リスト・コード・テーブル、ドラッグ操作、Markdown ショートカット、画像 / 添付（各 5 MB 以下）、端末への暗号化自動保存、全文検索、タグ、お気に入り、変更履歴。
- **保管庫**: 無操作自動ロック（既定 5 分、5 / 15 / 30 分から選択可・無効化不可）、手動ロック、ローカル / 同期保管庫の予備パスキー管理、復旧キーによる解除、VAK / VMK ローテーション。
- **同期**: ページごとの Yjs CRDT と Durable Objects / WebSocket、暗号文 outbox、再接続・冪等再送、削除同期。同一ページの同時編集は自動統合し、他ページの取得には 30 秒ごと / 再接続 / 手動の差分同期も使用します。
- **バックアップ**: 現在の全アイテム（削除状態を含む）と添付を暗号化形式で書き出し、マニフェスト認証後に復元します。「データとバックアップ」に端末内暗号文量の概算と 64 MiB 上限を表示します（鍵や未取得添付により実ファイルは概算より大きくなる場合があり、上限超過時は書き出しを中止）。参照されている未取得添付はオンラインで取得・検証します。変更履歴の全世代は含めず、復元は既存アイテムを上書きせず同一保管庫の不足アイテムのみ追加します。
- **PWA**: 本番ビルドで有効。アプリコードと公開シェルをキャッシュし、オフラインで再読み込み・解除・編集できます（API 応答はキャッシュしません）。
- **オフライン利用**: オンラインで同期に接続し、サイドバーの「オフライン利用」で対象ページを選び、「本文と添付を取得」を押します。「この端末で利用可能」は確認時点の本文と参照添付を端末で開けることを示します。子ページやリンク先は個別に取得してください。別端末で更新した場合は再取得が必要です。ブラウザのデータ削除や容量回収で保存内容が失われることがあります。クラウドのパスキーでオフライン解除できない場合に備えて復旧キーを保管してください。
- **端末の容量を空ける**: 「オフライン利用」で本文と添付の概算サイズを確認し、同期済みのキャッシュを個別または一括で解放できます。開いているページや未送信の変更があるページは保護されます。ページ一覧と履歴は残り、本文と添付はオンラインで再取得できます。複数のページで使う添付は各ページの概算に含まれ、ほかのページで必要な間は残ります。
- **自動保存**: 本文は入力し始めに保存を開始し、連続入力はまとめて保存します。保存中や失敗の表示がある間はアプリを終了せず、失敗時は同期ステータスから保存を再試行してください。同期を有効にしている場合、端末に保存済みでも送信待ちの変更は「未同期」です。バックグラウンド移行や強制終了で保存が中断されると、最後に端末保存が完了した後の入力は復元できない場合があります。
- **サイドバー**: 右端ドラッグまたは境界フォーカス時の矢印キー・Home・End で幅を調整でき、幅はブラウザ内に保存します。上部をまとめてスクロールし、タグと下部の設定・ロック操作は固定します。
- **ページ一覧**: 親の直下に子をまとめ、字下げ・ガイド線・開閉ボタンで階層を表示します。同一階層のページはドラッグまたは `Alt + ↑ / ↓` で並べ替えでき、子ページは親と一緒に移動します。並び順は暗号化して保存・同期され、本文編集では変わりません。
- **旧パスワード管理機能の廃止**: パスワード管理機能は廃止し、新しい保管庫はメモ専用です。既存の暗号化データと鍵は消去せず、旧保管庫・バックアップのメモを読み込めます。旧パスワード用データは一覧表示・編集・新規同期の対象外とし、暗号化バックアップには現行の保管庫方式と復旧キーで保護したまま保持します。

### ブラウザの保存領域

「設定とセキュリティ → データとバックアップ」で、サイト全体の使用量・上限の概算と、選択中のアカウントのバックアップ概算を別々に確認できます。使用率 90% 以上で注意を表示します。概算は丸められる場合があり、空き容量や次の保存の成功を保証しません。

- 「永続化を申請」はこのサイトの自動削除を抑えるための任意の操作です。[Firefox は確認を表示し、Chromium 系や Safari は自動判定します](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)。[WebKit はホーム画面からの起動なども考慮します](https://webkit.org/blog/14403/updates-to-storage-policy/)。PWA のインストールだけで許可は保証されません。拒否・非対応でも利用を継続できます。見積もりや許可状態は送信せず、プライベートモードの判定にも使いません。
- 手動消去、端末の紛失・故障には永続化だけでは対応できません。ローカル専用のデータや未同期の変更はサーバーから復元できないため、暗号化バックアップを別の場所に保管し、ダウンロードの完了を確認してください。復旧キーは別に保管してください。
- 容量不足や書き込み中断時は画面を閉じず、Veylo のサイトデータを残して端末の空き容量を増やします。未保存の編集はメモリにしか残っていない場合があります。保存状態から「保存を再試行」を選び、保存後に同期・バックアップを確認してください。添付・インポート・復元が中断した場合は対象を確認して再試行します。

## ワークスペースの設定・参加

サイドバー上部の選択欄でワークスペースを切り替え、設定ボタン（または「設定とセキュリティ → ワークスペース」）から名前変更・新規作成・招待・参加を操作できます。既存のメモは自分専用の個人ワークスペースへ引き継がれます。

- **招待と権限**: 追加ワークスペースの作成・招待・参加にはオンライン接続・パスキーログイン・端末承認が必要です。所有者は「閲覧のみ」（初期値）または「編集可」を選び、7 日間有効・1 回限りの招待リンクを発行できます。受け取った人はリンクを開き、保管庫を解除して「ワークスペースに参加」を押します（参加欄は招待リンクと従来の招待コードの両方に対応）。
- **権限変更とオフライン編集**: 所有者は「メンバーの権限」からアカウント ID で照合して参加後も権限変更できます。「閲覧のみ」はメモ・履歴・添付の閲覧、「編集可」はページの作成・変更・削除と添付追加が可能です（追加前から参加済みのメンバーと発行済み招待は「編集可」を引き継ぎ）。「編集可」メンバーは取得済みメモをオフライン編集でき、「閲覧のみ」へ変更された場合は未送信編集を端末内に保持し、再び「編集可」になるまで送信を保留します。
- **暗号化とバックアップ**: ワークスペース名とメモはワークスペースごとの鍵で暗号化されます。未使用の招待リンクを入手した人は承認済み端末から参加できるため、招待対象者のみに共有してください（リンク内の復号秘密はブラウザ内のみで使用）。バックアップには端末にある全ワークスペースのメモ・添付・暗号化鍵を含みます。個人保管庫の鍵ローテーションは共有ワークスペースの鍵を変更しません。
- **メンバーと招待の管理**: 参加者は設定からワークスペースのメンバーと権限を確認できます。所有者は未使用の招待を取り消せます。取り消したリンクでのプレビュー・参加はできなくなります。
- **脱退と鍵更新**: 本人脱退は開発環境で検証中です。脱退にパスキーでの再認証を求め、脱退が確定すると既存の招待を無効化し、所有者による共有鍵の更新までクラウドへの書き込みを停止します。所有者は全員への共有停止と鍵更新を行えます。取得済みの平文・旧鍵・暗号文は回収できません。
- **端末別配布の検証環境**では、失効した端末に現行の共有鍵を配布したワークスペースも鍵更新待ちになります。復旧時に他の端末を一括失効した場合も同様です。編集は端末内に残ります。所有者は「参加資格・端末の変更を確認」で配布先を確認し、共有鍵を更新してください。所有者の全端末を失った場合の復旧は未対応です。
- **未送信の下書きの復旧**: 再参加前の下書きや失効後に端末へ残った下書きは、ワークスペース設定の「個人保管庫へコピー」で元の下書きを端末に残したまま複製できます。再参加後、編集権限がある場合は「共有の送信待ちに追加」で下書きを再暗号化して端末に保存します。クラウド側での送信確定までは未同期として画面上部の同期ステータスで確認できます。
  - 更新反映時は同期する全ブラウザを再読み込みしてください。承認済み別端末は最新鍵束取得後に一度ロックし、再解除後に未送信編集・添付を現行鍵で再暗号化して送信します。失効参加者の未送信編集は端末内に保持されますが送信されません。既存履歴とアップロード済み添付は過去鍵で読み取れます。旧形式で共有鍵を 100 回更新したワークスペースでは、次の更新で鍵履歴を分割形式へ移行します。
- **既存環境への DB 移行**: ローカルでは `bun run db:migrate` で `0002_workspaces.sql` を適用します（本番は `bun run deploy` が公開前に自動適用）。

## Markdown・Obsidian・Notion からインポート

1. Markdown フォルダまたは Obsidian Vault を添付と一緒に ZIP にします。Notion の場合はページの「… → エクスポート」で **Markdown & CSV** を選択し、サブページとフォルダを含めて書き出します（ワークスペース全体のエクスポートも同形式で対応）。[Notion の公式手順](https://www.notion.com/help/export-your-content)
2. Veylo の保管庫を解除し、「設定とセキュリティ → データとバックアップ → Markdown・Obsidian・Notionからインポート」（またはサイドバーのページ一覧にあるインポートボタン）を開きます。
3. ZIP を解凍せず選択し、ページ数・添付数・注意事項を確認して「インポート」を押します（単独の UTF-8 Markdown / CSV も対応）。

- Markdown のあるフォルダには同名ページを使い、なければ親ページを作成します。Obsidian の `.obsidian` と `.trash` は除外します。`[[ページ名|表示名]]` はページへのリンク、単独行の `![[画像.png]]` は画像になります。同名ファイルが複数ある場合はフォルダを含むパスを指定してください。見出しへのリンクはページ単位で開きます。
- 先頭の YAML frontmatter から `tags: [仕事, 計画]` や複数行のリストを取り込みます（20 件、各 40 文字まで）。タグを取り込むとき、他のプロパティは移行しません。Markdown の `$...$` はインライン数式に、`$$...$$` は数式ブロックに変換します。
- **取り込み内容と処理**: タイトル、標準ブロック、フォルダに基づく親子関係、エクスポート内のページ間リンク（Notion ページ URL の内部リンク変換を含む）、画像・ファイルを取り込みます。CSV は編集可能な通常の表へ変換し、本文から参照されない同梱ファイルは「その他の添付ファイル」ページへまとめます。解析・変換・暗号化はブラウザ内で完結し、平文をサーバーへ送信しません。全件検証・暗号化後に単一の IndexedDB トランザクションで保存し、既存ページは上書きしません（再取り込み時はコピー追加）。
- **制限と対象外**: 入力 ZIP と展開累計は各 64 MB、添付各 5 MB、Markdown / CSV 各 512 KB、ページ・添付各 1,000 件、ZIP 内エントリー 5,000 件、CSV 100 列・50,000 セルまで。変換後ページには既存の暗号文サイズ上限も適用します。Notion 固有のデータベースビュー・リレーション・関数プロパティ、コメント、履歴、複雑な装飾・レイアウトの完全再現、HTML / PDF エクスポートは対象外です。外部メディアは自動取得せずリンクへ変換し、欠けた参照は取り込み前に表示します。

## ページやワークスペースを Markdown で書き出す

ページ上部の「Markdownを書き出す」を開き、「このページのみ」「このページとすべての子ページ」「ワークスペース全体」から範囲を選び、平文で保存することを確認して「書き出す」を押します。単一ページで添付がなければ UTF-8 の `.md`、それ以外は ZIP を保存します。ファイル名には同名ページを区別するためページ ID が付きます。**出力は暗号化されません。** 端末に保存したコピーはロックや共有停止後も残ります。復元用には暗号化バックアップを使ってください。

- 一括書き出しでは、親ページの Markdown と同名のフォルダに子ページを配置し、添付は ZIP 直下の `assets/` にまとめます。ゴミ箱・履歴・タグ・コメントは含みません。共有先の閲覧者とページロック中の利用者も、閲覧できる範囲で書き出せます。
- タイトル・本文・見出し・箇条書き・番号付きリスト・チェック状態・コード・表を変換します。表は先頭行を見出しにし、結合や幅は保持しません。数式は LaTeX 原文をコードブロックまたはインラインの文字列として残します。装飾・折りたたみ状態は失われ、コールアウトは引用、目次は省略になります。
- 一括書き出しの範囲内のページ参照は相対リンクに変換します。単一ページ書き出しや範囲外の参照は表示文と `#page=<ID>` を残すため、他のアプリや再取り込み後には移動できないことがあります。認証情報のない HTTP(S) リンクを残し、危険な URL は表示文だけにします。添付は相対リンクで参照し、一部の拡張子には `.bin` を付けます。
- 一括書き出しは 1,000 ページ、ZIP 内のページパスは UTF-8 で 4,095 バイトまでです。本文は変換後 1 ページあたり 5 MiB、添付は重複を除き 256 件、本文と添付の合計は 32 MiB までです。オフラインで未取得の本文・添付がある場合や上限超過時は保存しません。処理中はキャンセルできます。変換時のリンクや未対応ブロックの省略は画面で通知します。再取り込みには上記のインポート制限も適用されます。

## 確認コマンド

変更範囲別の検証、初回セットアップ、全体検証、テスト実行条件は [docs/VERIFICATION.md](docs/VERIFICATION.md) を参照してください。PR の Browser Mode テストは [.github/workflows/pr-tests.yml](.github/workflows/pr-tests.yml)、Cloudflare Builds の検証は `bun run ci` が正本です。

## バージョンと修正リリース

アプリ全体のバージョンはルート `package.json` の `version` のみで管理し（`0.1.0` 開始）、各 `apps/*/package.json`・`packages/*/package.json` には `version` を定義しません。設定画面はルートの値を表示します。修正リリースごとにパッチ番号を 1 つ上げ（`0.1.0` → `0.1.1`）、同一リリース内の複数修正は 1 回の更新にまとめます。

```sh
bun pm version patch --no-git-tag-version
bun install --lockfile-only --ignore-scripts
```

ルートの `package.json` と更新された `bun.lock` を修正と一緒にコミットし、検証後にビルド・デプロイします。暗号・バックアップ・同期形式や DB スキーマのバージョンはリリース番号と独立して互換性に基づいて管理します。

## デプロイ

Cloudflare 設定は [apps/web/cloudflare.config.ts](apps/web/cloudflare.config.ts) と [apps/web/deployment-settings.ts](apps/web/deployment-settings.ts) で開発用と本番用を分離しています。

| 環境 | モード        | Worker / D1 / R2                                 | 公開先                    |
| ---- | ------------- | ------------------------------------------------ | ------------------------- |
| dev  | デフォルト    | `veylo-dev` / `veylo-db-dev` / `veylo-files-dev` | `http://localhost:4317`   |
| prod | `--mode prod` | `veylo` / `veylo-db` / `veylo-files`             | `https://veylo.ken41.com` |

`bun run dev` / `bun run build` / `bun run db:migrate` は dev 設定、`bun run deploy` と Cloudflare Workers Builds の本番公開は prod 設定を使用します。`cf` CLI を直接実行する場合は `bun run cf <コマンド>`（本番設定は `--mode prod`）を使用してください。

### Web Push（任意）

D1 マイグレーション適用後、対象 Worker のランタイムに専用の P-256 鍵ペアと連絡先を Secret として設定します（`cf deploy` では手動追加した平文の Text 変数が次回デプロイ時に消えるため、3つとも Secret で登録します）。次のコマンドで VAPID 鍵ペアを自動生成し、`cf workers secrets update` で登録できます。

```sh
bun run push:setup
# 連絡先や対象環境を指定する場合（--dry-run で事前確認可）
bun run push:setup --subject mailto:ops@example.com
```

`VAPID_PUBLIC_KEY`（非圧縮公開鍵 65 バイト）と `VAPID_PRIVATE_KEY`（秘密鍵スカラー 32 バイト）をパディングなしの Base64URL で両方環境変数に指定すれば既存の鍵を登録できます。`VAPID_SUBJECT` の既定値は対象環境の `APP_ORIGIN`（本番は `https://veylo.ken41.com`）です。いずれかが未設定なら新規購読・送信は無効で、鍵の変更後はブラウザで再購読が必要です。

### 初回準備と公開手順

1. Cloudflare で R2 を有効化し、同一アカウントに `ken41.com` のアクティブな Zone を用意します（ローカル開発には認証情報不要）。
2. `.env.example` を `.env` へコピーし、`CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN` を設定します。API トークンは対象アカウントに限定し、「Edit Cloudflare Workers」テンプレートへ **D1: Edit / Workers R2 Storage: Edit / Account Settings: Read / Turnstile の編集権限**、および `ken41.com` Zone の **Zone: Read / Workers Routes: Edit** を追加します。
3. 依存関係導入後、初回も更新時も次を実行します。

```sh
bun install --frozen-lockfile
bun run deploy
```

- **デプロイ処理**: 既存の D1 / R2 を再利用し、未作成なら `veylo-db` / `veylo-files` を作成します（`deployment-settings.ts` に D1 ID が指定済みなら優先）。続いて本番ビルド → 未適用 D1 マイグレーション → Worker / 静的ファイル / Durable Objects 公開を順に実行し、途中失敗時は停止します（DB 移行後に公開が失敗した場合、適用済み移行は残存）。
- **Turnstile 設定**: `bun run deploy` は専用ホスト `verify-veylo.ken41.com` 用の `Veylo` Turnstile ウィジェットを再利用・自動作成し、公開キーを `apps/web/cloudflare.deploy.json` へ出力、秘密キーは権限を制限した一時ファイルから `cf deploy --secrets-file` でコードと同時に登録して削除します（秘密キーは Git・公開設定・ブラウザに含めない）。開発設定のみ Cloudflare 公式テストキーを使用し、本番・ローカル以外でテストキーを設定すると API は停止します。保管庫の公開前に別 Worker（`veylo-verification` / [専用 Worker](apps/verification/cloudflare.config.ts)）を本体（`veylo`）と分離して `bun run deploy:verification` でデプロイします。専用ホストのカスタムドメイン・証明書と Widget の枠が必要です。ホスト変更時は専用 Worker の `domains` と `APP_ORIGIN` を合わせ、保管庫ホストの先頭に `verify-` を付けた別ホストを使います。旧 Widget の署名 Cookie はキー切替時に再確認が必要です。[トークン検証](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/) · [テストキー](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)
- **ドメイン・Passkey・確認コマンド**: 本番は `https://veylo.ken41.com`（`RP_ID: veylo.ken41.com`、`workers.dev` 無効、`domains` でカスタムドメインと証明書を管理、[カスタムドメイン](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)）。解決した D1 ID 等は Git 管理外の `apps/web/cloudflare.deploy.json` へ出力し（元の設定ファイルは不変）、公開後に同 HTTPS ドメインで Passkey 登録・ログイン・新端末承認を検証してください（公開ドメインを変更すると既存 Passkey は利用不可）。
  - `bun run deploy:check`: dev 設定でビルドと dry-run（リモート変更なし）。生成済み本番設定を使う場合は `VEYLO_DEPLOY_CONFIG="$PWD/apps/web/cloudflare.deploy.json" bun run build --mode prod && VEYLO_DEPLOY_CONFIG="$PWD/apps/web/cloudflare.deploy.json" bun run cf deploy --dry-run --prebuilt --mode prod --no-provision`。
  - 公開時は `cf` の Build Output（`.cloudflare/output/v1/`）を `--prebuilt` でデプロイします。DB 移行のみの再実行は `bun run db:migrate:remote` を使用します。

### Cloudflare Workers Builds による CI/CD

初回デプロイ後、Cloudflare ダッシュボードの **Workers & Pages → veylo → Settings → Builds → Connect** から GitHub `kenshiro41/veylo` を接続します（初回のみ GitHub App 承認が必要。[GitHub 連携の公式手順](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/)）。

| 設定                                    | 値                                            |
| --------------------------------------- | --------------------------------------------- |
| Production branch                       | `main`                                        |
| Root directory                          | リポジトリのルート `/`（`apps/web` ではない） |
| Build command                           | `bun install --frozen-lockfile && bun run ci` |
| Deploy command                          | `bun run deploy`                              |
| Preview builds / 非本番ブランチのビルド | 無効                                          |
| API token                               | 初回デプロイと同じ権限のユーザー API トークン |
| Build variable: `CLOUDFLARE_ACCOUNT_ID` | `.env` と同じアカウント ID                    |

Workers Builds が渡す `CLOUDFLARE_API_TOKEN` を使用します（自動生成トークン使用時は **D1: Edit** を追加。ビルド用認証情報はランタイム Variables & Secrets に設定しない）。Bun バージョンはルート `package.json` の `packageManager` を参照します。[ビルド設定](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) · [ビルド環境](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/)

#### ビルド対象の変更パス

本番ビルド設定の Build watch paths に [.github/cloudflare-build-watch.json](.github/cloudflare-build-watch.json) の `path_includes` / `path_excludes` を設定します。Cloudflare の `*` はディレクトリ区切りも含めて一致し、除外が優先されます。アプリ・共有パッケージ・SQL マイグレーション・依存・本番ビルドおよびデプロイの入力を監視します。テスト・専用 fixture / mock・Storybook・Drizzle の移行メタデータ・ドキュメント・CI のみの変更は監視対象外です。公開用の静的アセットと SQL マイグレーションは監視対象に含めます。除外するファイル名規約はテスト専用とし、本番コードやビルド入力を追加・移動する場合は監視パスも確認します。

監視パスの正本は上記 JSON です。GitHub Actions の [Cloudflare build watch paths](.github/workflows/cloudflare-build-watch.yml) が JSON・同期コード・Workflow の変更を `main` への push 時に同期します。Cloudflare のビルドとは独立しており、既存のビルド・デプロイコマンドは変更しません。

初回のみ GitHub リポジトリの **Settings → Secrets and variables → Actions** で次を登録します。

| 種別     | 名前                           | 値                                                      |
| -------- | ------------------------------ | ------------------------------------------------------- |
| Secret   | `CLOUDFLARE_BUILDS_API_TOKEN`  | 対象アカウントに限定したユーザー所有の専用 API トークン |
| Variable | `CLOUDFLARE_BUILDS_ACCOUNT_ID` | Cloudflare アカウント ID                                |
| Variable | `CLOUDFLARE_BUILDS_WORKER_TAG` | `veylo` Worker の script_tag（Worker 名ではなくタグ）   |

専用トークンは Cloudflare の [My Profile → API Tokens](https://dash.cloudflare.com/profile/api-tokens) で発行するユーザー所有の API トークンとします。Permissions は Account → Workers Builds Configuration → Edit（API 権限名 Workers CI Write）のみ、Account Resources は Worker が所属するアカウントに限定します。[Workers Builds API の認証要件](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/#create-an-api-token) により、アカウント所有の API トークンは権限が正しくても Invalid token となります。既存デプロイ用トークンとは分離し、D1 や Workers Scripts の編集権限は付与しません。Worker タグの取得には Workers Scripts の Read 権限が必要ですが、タグを登録済みの同期処理には不要です。Worker 単位のビルド設定 API で Worker タグ・GitHub リポジトリ ID・所有者・名前・本番ブランチが main であることを照合し、production_settings の監視パスだけを更新します。

登録後、GitHub の Actions → Cloudflare build watch paths → Run workflow で `main` を選択して初回同期します（`gh workflow run cloudflare-build-watch.yml --ref main` でも実行可能）。以降は JSON を `main` にマージすれば自動同期します。同期は直列化し、実行時の最新 `main` を取得して、変更がある場合だけ API で path_includes / path_excludes を更新し、再取得で照合します。認証情報が未登録の場合や API・対象照合に失敗した場合は Workflow が失敗します。原因を解消後、同じ `main` 限定の手動実行で復旧してください。PR の検証はモック API で行い、書き込み用トークンを使用しません。

設定変更と同じ push に対する Cloudflare ビルド起動可否は、同期前の旧設定で判断される場合があります。手動ビルド、空の push、20 コミット以上または 3,000 ファイル以上を含む push など、[Cloudflare の仕様](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/) による例外ではビルドが起動します。

設定後は監視対象を変更する `main` への push / マージで型チェック → lint → デプロイテスト → 実 workerd テスト → 本番ビルド → D1 移行 → 公開が自動実行されます（検証・ビルド失敗時は移行と公開を行わない）。PR の必須検証は GitHub Actions の `native-required` で強制し、main の最新状態への追従を要求します。`release-candidate` ラベル付き PR は全検証の成功を要求します。通常の main 更新による自動公開はラベルを必須としません。詳細は [docs/VERIFICATION.md](docs/VERIFICATION.md) を参照してください。

### 同期基盤・マイグレーション上の運用事項

- **Durable Objects (`PageRoom`)**: `PAGES` binding と `page-rooms-v1` SQLite クラス移行で作成し、Web と同一 Worker から export します。WebSocket は Hibernation API を使用し、暗号化スナップショットと再送履歴は D1 に永続化します（サーバーは CRDT を復号・統合しない）。HTTP 保存は D1 成功時点で ACK を返して DO へ直接通知し、通知欠落は WebSocket 再接続や 60 秒ごとの照合で D1 履歴から回復します。
- **旧通知 Queue Consumer の整理**: 旧構成からの更新時は Worker が旧通知バッチを受領済みにします。v0.1.69 公開後、`Queues: Edit` 権限で `bun run cf queues consumer delete veylo-sync-notifications` を 1 度実行すると consumer 登録を解除できます。[Consumer の解除](https://developers.cloudflare.com/queues/reference/how-queues-works/#remove-a-consumer)
- **CRDT 移行**: 既存ページは初回編集時に CRDT 状態を追加し、同一旧リビジョンから移行した端末同士は統合できます（共通 CRDT 履歴のない旧形式との競合は手動選択を維持）。古いクライアントは CRDT 状態を保持しないため同期端末をまとめて更新してください。CRDT 履歴も既存のページ暗号文サイズ上限に含まれます。
- **D1 マイグレーション `0008_medical_human_torch.sql`**: 既存暗号文とカーソルを `sync_events` へ移行し旧同期テーブルを削除します。旧 Worker の同期書き込みは移行後に失敗するため、適用と新版 Worker への切り替えは同一メンテナンス時間帯に行います。

### Cloudflare の実行環境と Free プラン

本番は `workerd` + `nodejs_compat`（互換日 `2026-11-10`。[Node.js 互換 API](https://developers.cloudflare.com/workers/runtime-apis/nodejs/)）。公開シェルは TanStack Start の SPA モードで `.cloudflare/output/v1/workers/default/assets/index.html` へ事前生成して Workers Static Assets から配信し、生成 `_headers` でインラインスクリプトの SHA-256 を許可します。`/api`・`/api/*`・`/s/*` は `runWorkerFirst` により SPA HTML へ置き換わりません（`bun run test:pwa` で本番プレビューの CSP・API ルーティング・オフライン再読み込みを検証可能）。

Free プランへもデプロイ可能ですが、**全機能が常に無料枠内で動作する保証はありません**。Passkey 検証、大きなページ、最大 5 MB 添付 JSON の検証・変換は Free の CPU 上限を超える可能性があるため、最大サイズを含む本番運用は Workers Paid を推奨します（ローカル workerd は本番 CPU 上限を再現しないため、Free 利用時は公開先で CPU 時間と `exceededCpu` を確認してください。[Workers の制限](https://developers.cloudflare.com/workers/platform/limits/)）。

| 対象            | Free の主な上限と実装側の対応                                                                                                                                                                                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker          | API 等の Worker 呼び出し 10 万件/日、CPU 10ms/リクエスト、メモリ 128 MB。画面は静的配信し、同期は最大 100 件かつ暗号文約 1 MB までに分割（単独で 1 MB を超える既存イベントは 1 件で返して進行を保証）。[公式制限](https://developers.cloudflare.com/workers/platform/limits/)                                                                             |
| D1              | 1 DB 500 MB、全 DB 合計 5 GB、読み取り 500 万行/日、書き込み 10 万行/日、50 クエリ/リクエスト、100 パラメータ/SQL、行 2 MB。履歴鍵登録は 10 件ずつの SQL を単一原子的バッチへ統合。通常 API 本文上限 1,100,000 バイト。[制限](https://developers.cloudflare.com/d1/platform/limits/) · [料金](https://developers.cloudflare.com/d1/platform/pricing/)     |
| Durable Objects | Free 利用可能な SQLite 版を `new_sqlite_classes` で作成。10 万リクエスト/日、実行時間 13,000 GB-s/日。Hibernation API を使用し、配信先認可は 1 回の D1 クエリで確認。60 秒ごとの照合で認可・履歴・メタデータを確認（照合時は DO 起動と D1 読み取り・実行時間を消費）。[料金と無料枠](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| R2              | Standard 無料枠 10 GB-month、Class A 100 万回/月、Class B 1,000 万回/月。添付 API 本文は Base64 化を含め 7,100,000 バイトまで。R2 の別途有効化が必要で、無料枠超過分は従量課金。[料金](https://developers.cloudflare.com/r2/pricing/)                                                                                                                     |

D1 の現在状態・変更履歴・同期イベントは追記専用の `sync_events` を共有し、各変更で本体と索引への書き込みが発生します（詳細は [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#永続化)）。日次上限や容量に達するとクラウド操作は失敗しますが、ブラウザ内編集と暗号化バックアップはクラウド利用枠に依存しません。

## 設計・検証ドキュメント

- [アーキテクチャ](docs/ARCHITECTURE.md) / [認証・保管庫・復旧](docs/AUTHENTICATION.md) / [セキュリティ設計](docs/SECURITY.md) / [退会の設計と隔離検証](docs/ACCOUNT_ERASURE_DESIGN.md) / [コーディング規約](docs/CODING_STANDARDS.md)
- [同期状態遷移と責務設計](docs/SYNC_STATE_MACHINE.md) / [フロントエンド状態所有とキャッシュ境界設計](docs/STATE_OWNERSHIP.md)
- [デザインシステム](docs/DESIGN_SYSTEM.md) / [監視と障害追跡](docs/OBSERVABILITY.md) / [品質検証と実行記録](docs/VERIFICATION.md)

未完了の改善・不具合は [GitHub Issues](https://github.com/kenshiro41/veylo/issues) で管理します。完了済みの設計判断は現行仕様書・ADR に残し、過去の監査報告・計画・数値詳細は Git 履歴から参照できます。

## セキュリティ境界の前提

ブラウザや拡張機能自体の侵害、解除中端末へのアクセス、既に復号済み端末からの情報回収は E2EE で防げません。端末失効は以後のサーバーアクセスを止めるものであり、オフライン端末の既存データを遠隔消去しません。初回端末での悪意あるサーバーによる完全な履歴巻き戻しを検証する外部チェックポイントはありません。実運用前には独立した暗号・WebAuthn・運用レビューを実施してください。
