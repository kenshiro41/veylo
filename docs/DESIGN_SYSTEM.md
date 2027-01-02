# デザインシステム

## トークン

`apps/web/src/tokens.css` を共通トークンの正本とする。色は用途（paper、canvas、ink、muted、accent、line、wash、hover）で選び、ライト・ダークで同じ変数名を使う。文字サイズ・余白・角丸・境界線・フォーカス・レイヤー（`--layer-editor-chrome`、`--layer-notification`、`--layer-backdrop`、`--layer-sidebar`、`--layer-popover`、`--layer-modal`）・浮動要素の影（`--shadow-popover`）・無効状態の透過度（`--disabled-opacity`）も共通変数から選ぶ。タイポグラフィとアイコンは PC で `--text-xs` 12px / `--text-sm` 13px / `--text-base` 15px、`--icon-sm` 14px / `--icon-md` 16px とし、960px 以下または coarse pointer では `--text-sm` 14px / `--text-base` 16px、coarse pointer では `--icon-sm` 16px / `--icon-md` 18px に拡大する。エディタの独立したテーマ境界は BlockNote の `data-color-scheme` を利用する。共通 UI とエディタは同じトークンを参照し、BlockNote の既定テーマより優先されるセレクタで色を対応付ける。Primary ボタンはアプリアイコンの背景色と同じ `--primary` を両テーマで使用し、`--on-primary` と `--primary-hover` で文字色と操作状態を表現する。選択文字・フォーカス等の `--accent` はライトでは `--primary`、ダークでは可読性の高い同系色を使用する。状態は `accent`、`wash`、`hover`、`focus-ring`、`focus-offset` を使用する。装飾的な区切りや面の境界には `line`、入力欄やボタンなど操作部品の識別に必要な境界には `control-line` を用いる。ダークテーマでは操作部品の境界・フォーカスと隣接色のコントラスト比 3:1 以上を確保する。

### サイズ体系・整列・状態表現

| 用途             | トークン / 値                               | 適用対象                                                                                                                                                        |
| ---------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 小型操作         | `--control-sm` (28px) / `--icon-sm` (14px)  | セクション見出しの補助ボタン、小型 `Button`、`IconButton size="sm"`、競合チップ                                                                                 |
| 行・一覧・選択   | `--control-row` (32px) / `--icon-md` (16px) | ワークスペース切替・サイドバー検索・ナビ・ページ行・タグ行・フッター行、トップバー操作、`Select` トリガー・検索・選択肢、設定タブ、文書アクション・プロパティ行 |
| 標準操作         | `--control-md` (36px) / `--icon-md` (16px)  | ダイアログやフォームの通常 `Button`、標準 `IconButton`、デスクトップの入力欄（`Field`）                                                                         |
| タッチ領域       | `--control-touch` (44px)                    | `@media (pointer: coarse)` の入力欄（`Field`）、および全インタラクティブ操作部品                                                                                |
| 行間・アイコン間 | `--space-0-5` (2px) / `--space-2` (8px)     | リスト・ナビ・メニュー項目の縦間隔（2–4px）、アイコンとラベルの水平間隔（8px）                                                                                  |

- **情報階層と表示方針（サイドバー / 文書）**: サイドバーはメモの閲覧・移動を主役とし、通常時に重複操作・過剰な枠線・常時展開フォームを置かない。
  - **ヘッダー**: 枠線なしの 1 行ワークスペース切替（権限・共有種別と `ワークスペースの設定` を切替メニュー内に統合）と検索トグル（クリック展開、検索中は常時表示、IME 対応 Escape とインライン解除）で構成する。
  - **中央スクロール領域**: ナビ（`すべてのページ` / `お気に入り` / 編集可能時の `今日のノート`）、その直下の `SearchSelect` ポップオーバー型タグフィルター（一覧の上へ浮動表示し、選択ごとにタグを追加・解除すると自動的に閉じる。選択したすべてのタグを含むページを表示）、アクティブタグバー（選択中のタグを個別に解除でき、複数選択時は一括解除も可能）、ページ一覧（`ページ` / `お気に入り` 見出し・共有状態・単一の `+` 追加操作・兄弟がある選択中ページのみ展開できる並べ替えポップオーバー、編集可能ワークスペースの各ページ行ではデスクトップのホバー / キーボードフォーカス時およびタッチ端末の常時 44px 領域で `…` コンテキストメニューから子ページ作成・お気に入り切替・ロック切替・複製・ゴミ箱へ移動を実行、空かつ編集可能時のみ `新しいページ`）を単一のスクロール領域に統合する。1,000 件超のページまたは 1,000 個超の固有タグが存在しても初期位置から即座に到達でき、相互に押し出さない構造を維持する。
  - **フッター**: `設定とセキュリティ`、`ロック`、`テーマ切り替え` に集約し、`端末の承認待ち` は要対応時のみ表示する。バージョン表示、Notion インポート、PC 版サイドバー幅調整の代替スライダーは設定モーダル（`データとバックアップ`）に集約し、通常の同期状態はトップバーの `SyncStatus` に一本化する。
  - **ページの絞り込み**: サイドバー検索とクイックページ移動は、検索語に `tag:work`（空白を含む場合は `tag:"Team Work"`）、`from:YYYY-MM-DD`・`to:YYYY-MM-DD`（端末の現地日付で両端を含む保存済み更新日）、`has:attachment`、`has:image`・`has:image:<語句>`（画像の alt / キャプション部分一致）、`has:code`・`has:code:<言語>`、`has:table`・`has:checklist`・`has:math`・`has:file`・`has:callout`、各 `no:*`、`is:favorite`、`is:locked` を AND 条件で組み合わせる。タグは大文字小文字を区別せず完全一致とする。更新日・ブロック種別フィルターは本文未取得のページを除外する。通常の本文検索は「画像」「image」等の語をブロック種別フィルターと区別する。検索語と条件は端末内でのみ評価する。
  - **クイックページ移動・コマンドパレット**: トップバー右端（`SyncStatus` の左）に `ページへ移動` アイコンボタン（`--control-row`、`aria-haspopup="dialog"`、`aria-keyshortcuts="Control+K Meta+K"`）を配置し、選択中テキストがある編集中の BlockNote リンク作成（`Ctrl/Cmd+K`）を妨げない範囲で `Ctrl/Cmd+K` と同じ `QuickOpenDialog` を起動する。`QuickOpenDialog` はページ検索（タイトル・親階層パス・お気に入り・現在位置・未取得本文バッジ）に加え、検索語一致時のセクション分離（`ページ` / `コマンド`）および `>` / `＞` プレフィックスによるコマンド専用検索で主要アクション（新規ページ作成・テーマ切替・ページロック切替・お気に入り切替・ページ複製・ゴミ箱へ移動・Markdown 書出・変更履歴・閲覧リンク管理・インポート・ゴミ箱・オフライン利用・設定・ワークスペース設定・保管庫ロック）を実行できる。現在の権限・ロック状態・本文取得状態・個人/共有ワークスペースに応じて実行不可コマンドを除外し、実行直前にも最新状態を再検証する。IME 変換中や結果空の状態で確定・閉鎖・フォーカス移動を行わず、未取得本文の検索対象外範囲を明示する。
- **整列と階層の例外**: サイドバー上部ヘッダー（`--space-2` 上下余白 + `--control-row`）とメイン上部のトップバー（`48px`）は下線境界と高さを揃える。サイドバーは外側余白 `8px`（`--space-2`）+ 行内側余白 `8px` により 16px アイコン軸 / 40px テキスト軸で統一し、階層のないフラット表示ではページ行も同一軸に揃える。子ページが存在する階層表示ではトグル列（`18px` + `2px`）と字下げ（`--tree-indent`）を適用する。文書のプロパティ欄（`タグ` / `親ページ`）のセレクト幅はデスクトップで `260px`（モバイル `100%`）に統一し、文書のページアイコン（44px）と認証・設定のテキスト入力（44px）は役割に応じた意図的な差異として維持する。
- **状態表現（ライト / ダーク共通）**: ホバーは `--hover`（文字は `--ink`）、選択・現在地は `--wash` 背景に `--accent` 文字、無効状態は `opacity: 0.55`、キーボードフォーカスは `--focus-ring` の `--accent` アウトラインで統一する。文書のタイトルと本文は例外として、編集位置を示す視認可能な `--ink` のキャレットまたは文字選択でフォーカスを表現する。区切り線・外枠は必要な境界（ヘッダー下・フッター上・入力欄・トリガー・ダイアログ）に限定し、不要な二重線や装飾枠を増やさない。
- **長い日本語・狭幅対応**: トリガー、パンくず、サイドバー行は `min-width: 0` と単一行省略（`text-overflow: ellipsis`）および `title` / accessible name で全文アクセスを保ちつつ横溢れを防ぐ。`Select` 選択肢やダイアログ内リストは `white-space: normal` と `overflow-wrap: anywhere` で折り返し、長い日本語でも区別・選択できるようにする。
- **レスポンシブ**: デスクトップは高密度な `28px / 32px / 36px` 体系（`Field` 入力欄は `36px`）と `12px / 13px / 15px` の文字、`14px / 16px` のアイコンを適用し、960px 以下または `@media (pointer: coarse)` では文字を `12px / 14px / 16px`、`@media (pointer: coarse)` ではアイコンを `16px / 18px` に拡大する。`@media (pointer: coarse)` ではすべての操作部品と入力欄を `--control-touch`（44px）以上へ拡張する。タッチ端末での iOS Safari 自動ズームを防ぎつつ利用者のピンチ拡大を妨げないため、`user-scalable=no` や `maximum-scale=1` は設定せず、`@media (pointer: coarse)` のテキスト入力（検索・選択フィルター・リンク入力・ダイアログフォームを含む）を `1rem`（16px）以上に保つ。
- **モバイル Viewport・Safe Area・Visual Viewport 契約（#302）**:
  - **Viewport と Safe Area トークン**: ルート HTML（`apps/web/src/routes/__root.tsx`）は `width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content` を指定し、`apps/web/src/tokens.css` の `:root` に `--safe-area-{top,right,bottom,left}: env(safe-area-inset-*, 0px)` を集約する。ルート全体への一律 padding や `100dvh` による不要な縦スクロールは使わず、背景面（Gate、Loading、NotFound、トップバー、モバイルドロワー、バックドロップ、下端ドック）は画面端まで伸ばし、内部の操作部品・通知・ポップオーバー境界のみ `var(--safe-area-*, 0px)` でノッチ・Dynamic Island・ホームインジケータ・横向き左右端を回避する。横向きノッチ端末の左端スワイプ開閉も `--safe-area-left` を加算したエッジ閾値で判定する。
  - **スクロール所有と Visual Viewport 同期**: 通常画面の縦スクロールはドキュメント（`window` / `html`）の単一スクロールに統一し、エディタ専用の内側スクロールコンテナ（`.bn-scroll-container` 等）を持たない。`useVisualViewportCssVars`（`apps/web/src/ui/hooks/use-visual-viewport.ts`）がアプリ起動中常時 `visualViewport` の `resize` / `scroll` と画面回転を購読し、React の再描画を起こさず `:root` に `--vv-{top,left,width,height,scale,center-x,center-y}` を同期する。仮想キーボード開閉判定（`useVirtualKeyboardOpen`）は `visualViewport.height * scale` でピンチ拡大を正規化し、レイアウト幅の 20% 超の変化時のみ回転基準高さをリセットする。
  - **モーダル・コマンドパレットの可視領域収容**: `Dialog` と `QuickOpenDialog` は `100vh` / `50%` 固定ではなく `--vv-top`・`--vv-height`・`--vv-center-x`・`--vv-center-y` と `--safe-area-*` の交差領域内に配置・`max-height` 制限し、iOS Safari / ホーム画面 PWA でソフトキーボードが `visualViewport` のみを縮小してもヘッダー・閉じる/確定ボタン・候補一覧の内部スクロールが画面外へ押し出されないようにする。

テーマ設定は `useTheme` が `localStorage` の `veylo-theme` を購読し、ルートの `html[data-mode]` に反映する。通常画面や 404 画面は共通トークンを利用し、`.app` / `.app.dark` とエディタの独立したテーマ境界を維持する。SSR はライトテーマで描画し、ハイドレーション後に端末設定を反映する。

## 共通 UI

ボタンはネイティブ HTML、ダイアログ・検索付き選択・ツールチップ・ポップオーバーは Ariakit を利用する。タグの追加・検索は日本語表示を維持する。検索結果がない場合はフォーカスを移動せず status で通知する。タグを追加できる入力は結果なしと扱わない。単純な操作にはネイティブ HTML を優先する。通知は Notice（通常の情報、エラーの alert、成功の output）、設定の案内は Banner、区切り付き見出しは SectionHeading、開閉式の詳細情報は Disclosure を利用する。操作の条件や通知内容など機能固有の判断は呼び出し元が所有する。

## コンポーネントカタログ

```sh
bun run storybook
bun run build:storybook
bun run test:storybook
```

Storybook は `http://127.0.0.1:6006` で起動し、静的出力は `apps/web/storybook/dist` に置く。アプリの Vite / Worker / PWA 設定と配信ディレクトリは独立させる。Story は `apps/web/storybook/*.stories.tsx` に CSF で追加し、既存の共通 UI を直接参照する。テーマは実アプリの `.app` / `.app.dark` と共通 CSS を利用する。

トークン値の正本は tokens.css、Props と実行可能な使用例は Story の Autodocs、使用方針は本書を正本とする。共通 UI 変更時は適用可能なバリアント・状態を Story に反映する。ライト / ダーク、PC / モバイルの viewport を切り替え、hover、Tab / Shift+Tab、Enter、Escape、フォーカス表示を確認する。操作ボタンには意味のあるラベル、アイコンボタンには accessible name、入力エラーには説明との関連付けを用いる。

単一選択は SearchSelect、タグの複数選択・追加は TagSelect、入力ラベルは Field、確認を伴うモーダルは Dialog（通常幅は `size="md"`、競合比較など広い表示には `size="lg"` (`min(92vw, 920px)`) を指定し、起点が非表示になる画面遷移では、パネルの寿命を包含する所有者が現在の復帰先を参照する `finalFocus` を指定）、補足説明には IconTooltip を利用する。ネイティブ input を Field に組み合わせる。復旧キー入力は RecoveryKeyField を使い、必須・任意・無効化の条件と秘密値の所有・破棄は各フォームが担当する。独立した共通 Menu は存在する場合にカタログへ追加する。

### エディタの浮動 UI・Slash Menu・コマンド契約

- **Portal 境界とテーマ継承**: BlockNote の `ComponentsContext` / 拡張コントローラー（Formatting Toolbar、Link Toolbar / Form Popover、Color Picker、Side / Block Menu、Table Handles / Menus、File Panel、Slash Menu、`@` Mention Menu / Page Picker、Emoji Picker、Tooltip）はすべて `usePortalElement()` が指す `.veylo-editor[data-color-scheme]` 配下へポータルし、`--shadow-popover`、`--layer-popover` 以下、`--disabled-opacity`、および `apps/web/src/ui/primitives/icon.tsx` のストロークアイコン体系へ統一する。ツールバー内ボタンの Tooltip も同様にポータルし、横スクロールコンテナで切り取られないようにする。
- **Slash Menu の分類と検索**: `apps/web/src/ui/editor/editor-command-catalog.ts` と `editor-commands.client.ts` を正本とし、`基本` / `メディア` / `高度なブロック` の 3 群で構成する。冗長な説明文（subtext）を省き、左アイコン・ラベル・右ショートカットバッジ（タッチ端末では非表示）に整理する。検索は `NFKC`・小文字化・カタカナ→ひらがな正規化で日本語/英語/Markdown 別名に一致させ、空結果はフォーカスを奪わずに `role="status"`（`一致するブロックがありません`）で通知する。IME 変換中の `Arrow` / `Enter` / `Escape` はエディタ側へ通し、候補確定を妨げない。
- **`@` ページメンション・内部ページリンク・バックリンク**:
  - `@` 入力（`EditorPageMentionController` / `EditorMentionMenuView`、`group: "ページ" | "メンバー"` の共通表示契約）および `/`・`+` メニューの `ページリンク`（`EditorPagePickerView`）から、現在認可済みワークスペース内の `items` のみを対象に日本語/英語正規化検索（タイトル・親階層パス・タグ）を行う。`user@example.com` 等のメールアドレス末尾、`link` / `code` マーク内、`codeBlock` 内では `@` 候補を開かず、IME 変換中のキー操作も保護する。候補はアイコン・タイトル・親階層パス・`現在` バッジで識別し、上限件数を超える場合はフッターで絞り込みを案内する。保管庫ロック・ワークスペース切替・アカウント切替時は開いている候補メニューを即座に閉鎖・破棄する。
  - 共有先では `@` に「メンバー」グループを加え、表示名で絞り込む。共通の `MemberAvatar` と役割を表示する。同名の場合は案内を添え、初期選択の Enter で確定せず、矢印移動後の Enter またはクリック・タップで選択する。ページリンク専用ピッカーには含めない。閲覧専用・履歴のメンションは非対話表示とする。
  - インライン要素 `pageMention`（`{ pageId, fallbackTitle }`）はページ ID（UUID）を正本とし、解除中の認可済み `items` から最新タイトル・アイコンをライブ解決する。削除・権限失効・別ワークスペース等で未解決の場合は存否や他スコープ情報を漏らさず `data-mention-missing="true"` と `fallbackTitle` で表示し、クリック時は共通エラー通知を出す。閲覧専用（Viewer）でもクリック遷移と `ReadOnlyLinkToolbarController`（開く・コピー）を提供し、履歴・競合の `PagePreview` では非対話要素として描画する。HTML 入出力では `data-page-mention` 属性付き `<a href="#page=<UUID>">` として往復し、Markdown 出力では `[最新タイトル](#page=<UUID>)` へ変換する（不正 ID や危険スキームは `href` を出力しない）。
  - 文書下部の `PageBacklinks` は参照元または本文未取得ページが存在するときのみ開閉式セクションを表示し、認可済みかつ復号済みのローカル本文のみから参照元ページと親階層パスを導出する。`uncachedPages` は自動取得・復号せず、未取得件数がある場合は集計対象外である限界を明示する。
- **非破壊オープン契約**: `/` 入力はインラインの `EditorSlashMenuController` を用い、PC Side Menu `+` とモバイルツールバー `+` は `openEditorInsertMenu` / `EditorInsertMenuController`（対象ブロックに追従する検索可能な Ariakit `Combobox`・ページリンクピッカー・絵文字ピッカー）を用いる。どちらも開くだけでは文書・Yjs 履歴・Undo スタックを変更せず、項目確定時のみ 1 回の挿入・置換をコミットし、対象ブロックのリモート削除・親ブロック移動時は操作を中断して閉じる。`Escape` キャンセル時は起動元（接続・可視な `+` ボタンまたはエディタ）へフォーカスを戻し、検索入力やキーボード操作は `+` メニュー自身のフォーカス境界内で完結させる。文書の編集領域自体は `--ink` キャレット主体でフォーカスを表示し、メニュー・ツールバー・パネル内の操作部品は `--focus-ring` の `--accent` アウトラインを維持する。
- **数式ブロック・インライン数式とカラムレイアウトの採否（#314）**:
  - **数式（採用）**: BlockNote 公開拡張 API（`createBlockSpec` の `math`・`createInlineContentSpec` の `inlineMath`）と遅延ロードするローカル `temml`（MIT、実行時依存 0 件、MathML Core 直接 DOM 生成）を採用する。`/` および `+` メニュー（`高度なブロック`）から `数式ブロック` / `インライン数式` を非破壊契約に沿って挿入でき、ブロック数式はインラインのライブプレビュー編集パネル（`Mod+Enter` 確定 / `Escape` キャンセル / `veylo:flush` 自動確定）、インライン数式は Portal 境界を共有するアンカーポップオーバー（編集・削除・キャンセル）を提供する。幅広の数式はブロック内横スクロールで狭幅端末のページ横溢れを防ぎ、`@media (pointer: coarse)` で 44px 以上のタッチ領域、`@media (forced-colors: active)` でシステムカラー境界を保証する。閲覧専用（Viewer / 共有メモ）および履歴・競合の `PagePreview` では非対話の MathML として表示する。
  - **カラムレイアウト（不採用）**: `@blocknote/xl-multi-column` は `GPL-3.0 OR PROPRIETARY` ライセンスであり現行ライセンス方針と不整合。BlockNote の公開 `createBlockSpec` はマルチスロットのコンテナノードを定義できず自前実装は内部スキーマのフォーク相当となるうえ、Veylo はモバイル PWA と最大幅 760px の単一カラム執筆・Markdown ポータビリティを重視しているため見送る（将来、MPL-2.0/MIT 等での上流提供またはライセンス適合および全幅表示 #315 の要件成立時に再評価）。
- **Storybook**: 既存 Story と重複させずに、`Editor/SlashMenu`（`Default` / `LongLabels` / `Empty` / `Loading`）、`Editor/MentionMenu`（`Members` / `Default` / `WithUncachedBacklinkLimit` / `LongLabels` / `Empty`）、`Editor/DocumentSearchBar`（`Default` / `Empty` / `NoMatches` / `WithReplace`）、`Editor/DocumentOutline`（`Default` / `LongJapanese` / `Empty` / `Floating`）、`Editor/PageTemplateStarter`（`Default` / `CenteredEmptyWorkspace` / `LongJapanese` / `Disabled`）、`Editor/Toolbar`（`DesktopFormatting` / `CompactMobileMenu` / `LinkToolbarStates` / `ReadOnlyLinkViewer`）、`Editor/BlockAndTable`（`RichBlocksEditable` / `ViewerReadOnly` / `TableEditable`）、`Editor/FileAndMedia`（`UploadPanelImage` / `UploadPanelFile` / `MediaAndBlockedExternal` / `AttachmentStatusStates`）で両テーマ・狭幅（320px / 390px）・状態・外部 URL 遮断・a11y（axe-core WCAG 2.0/2.1/2.2 AA）を確認する。
- **モバイル専用ツールバー・IME キャレット追従とタッチ領域**: 960px 以下の編集時は、閲覧専用では非表示、ソフトキーボード表示中は `MobileFormattingToolbarController`（OS キーボード上端に密着するため下端 safe area を二重加算せず左右 safe area のみ確保）、選択中は選択付近ツールバー、キーボード収納時 / ハードウェアキーボードでエディタフォーカス中は下端固定ドック（`<section data-testid="compact-editor-dock">`、`var(--safe-area-bottom, 0px)` 対応）を使い分ける。`useKeepMobileCaretVisible`（`apps/web/src/ui/editor/use-keep-mobile-caret-visible.client.ts`）は sticky トップバー下端からモバイルツールバー / ドック目標上端までの可視帯に対し、キャレット（および日本語 IME 変換中のライブ DOM 選択範囲）が帯外へ出たときだけ最小差分をドキュメントスクロールし、既に可視帯内にある場合・通常テキスト範囲選択中・補助入力フォーカス中・モーダル表示中は不要なジャンプを起こさない。`+` 挿入メニュー、インライン数式ポップオーバー、コード言語ピッカー、ページ内検索ハイライト移動も同じ `visualViewport` 座標系（`offsetTop` / `offsetLeft` / `width` / `height` とツールバー上端）に統一する。狭幅（320px–519px）の通常編集は `＋ / 元に戻す / やり直す / チェックリスト / 太字 / その他` に絞り、ブロック操作（種類変更・上下移動・インデント / 解除・複製・色・画像幅プリセット・削除）は Portal 境界を共有する `MobileBlockActionsMenu` に集約する。添付パネルはローカル暗号化アップロード専用（複数選択・写真/カメラ・貼り付け・PC ドラッグ対応、外部 URL 埋め込みタブなし）とし、画像選択時はツールバーから拡大プレビュー・表示幅プリセット・置換・ダウンロード・削除を 1 タップで実行でき、PDF 添付はヘッダー検証付きプレビューダイアログから安全にダウンロードまたは別タブ表示する。PC（`pointer: fine`）の密度を維持しつつ、`@media (pointer: coarse)`（hover 非依存制御は `@media (hover: none), (pointer: coarse)`）ではチェックリスト・トグル・コード言語選択・テーブルハンドル / 行列拡張・画像リサイズハンドル・添付操作/プレビュー部品・絵文字・メニュー・ツールバーを 44 CSS px 以上の実効ヒット領域・隣接非重複へ拡張し、`forced-colors: active` ではシステムカラー境界と選択状態、`prefers-reduced-motion: reduce` ではアニメーション無効を保証する。

Story のデータは架空の値とローカル状態に限定する。認証・ストレージ・同期・ネットワークへの接続は行わない。Autodocs と a11y パネルは単体の確認、Storybook 用 Playwright はカタログの実際の描画・テーマ・操作・axe の検証を担当する。アプリの状態遷移や統合操作は既存 Browser Mode / E2E を正本とし、同じケースを Story に網羅的に複製しない。PR 標準 CI には Storybook 検証を含めず、カタログ変更時に上記コマンドと関連テスト・本番ビルドを個別に実行する。

本番への混入確認では、Storybook のビルド前後の通常の本番ビルドで `apps/web/.cloudflare/output/v1/workers/default/assets` の JS / CSS と PWA 資産を比較し、Storybook の静的成果物やランタイムが含まれないことを確認する。

## CSS Modules

共通 UI は `apps/web/src/ui/primitives/` に置き、コンポーネントと対応する `*.module.css` を同じディレクトリに配置する。機能固有の実装・スタイルはその機能のディレクトリに置く。import したクラス名を JSX に指定する。グローバル CSS はリセット、トークン、外部ライブラリが所有する DOM に必要なスタイルに限定する。グローバルクラスは `.app` / `.dark`・`.veylo-editor` などのテーマ境界および外部ライブラリ DOM に限定する。テストは生成クラス名ではなく role、accessible name、必要な場合は test ID を使用する。

開発用クラス名にはファイル名とローカル名を含め、本番用は識別子の先頭を固定して短いハッシュを用いる。CSS Modules は PostCSS 変換を使用し、本番 CSS 圧縮には Lightning CSS を使用する。外部 DOM のセレクタ、レスポンシブ、フォーカス表示、タッチ領域、reduced motion を維持する。

## 検証とサイズ基準

配信サイズを比較する場合は、変更前後のコミットを同じ Bun・ブラウザ・環境変数で通常の本番ビルドを実行して計測する。依存関係は各コミット自身のロックファイルを使用する。性能プロファイル専用ビルドは通常の配信サイズ比較に用いない。

- `.cloudflare/output/v1/workers/default/assets` の JS・CSS ファイルの raw、gzip、Brotli バイト数と合計を記録する。
- HTML からの初期ロードと動的 import を含むエディタ読み込みを区別し、ブラウザのネットワーク記録で実際の取得対象を特定する。
- 独立した再ビルド、SSR とクライアントのクラス対応、異なるモジュール間の衝突を検査する。
- 架空データでライト・ダークおよびモバイル・デスクトップのスクリーンショットを比較する。

```sh
bun run format
bun run check:static
bun run test --project node scripts/css-modules.test.ts scripts/css-modules-build.test.ts
bun run build
bun scripts/measure-web-assets.ts
bun run test:preview --project=production tests/production/design-baseline.spec.ts --reporter=html
```

初期画面と保管庫作成から編集可能になるまでの操作は独立したブラウザコンテキストで実行する。各 viewport の 2 つの `loaded-assets` 添付を HTML レポートから保存し、同じビルドの成果物と照合する。

```sh
bun scripts/measure-web-assets.ts apps/web/.cloudflare/output/v1/workers/default/assets initial.json editor.json
```

`initial` は初期画面、`editorJourney` は新規ローカル保管庫の作成と編集画面まで、`additional` は後者で取得した資産から前者の集合を除いたものを表す。追加分は認証・作成フローを含むため、エディタ単体のサイズとは区別する。各ファイルの圧縮後サイズを合計した値であり、実際の HTTP 転送量ではない。テストでは Service Worker を無効化するため、PWA のプリキャッシュ転送と更新は別途検証する。比較では同一条件を維持する。

実際の Vite 開発変換と client/SSR 成果物は `scripts/css-modules-build.test.ts` で確認する。フルアプリの独立した本番ビルド間では、全変換環境のクラス名の記録を集約し、実際の client CSS/JS と照合する。

```sh
audit_dir="$(mktemp -d)"
VEYLO_CSS_MODULES_AUDIT="$audit_dir/first.jsonl" bun run build
cp -R apps/web/.cloudflare/output/v1/workers/default/assets "$audit_dir/first-client"
rm -rf apps/web/dist
VEYLO_CSS_MODULES_AUDIT="$audit_dir/second.jsonl" bun run build
bun scripts/verify-css-build.ts "$audit_dir/first.jsonl" "$audit_dir/first-client" \
  "$audit_dir/second.jsonl" apps/web/.cloudflare/output/v1/workers/default/assets
```

監査ファイルは絶対パスの新規ファイルを使用し、配信ディレクトリの外に置く。異なる環境間の衝突、同一クラスの不一致、再ビルド間のクラス対応と成果物の差異を検査する。

### 段階別ロード・遅延読み込みと PWA プリキャッシュ契約

- **遅延読み込み契約（SW 無効時）**: ロック画面初期表示（`lockedGate`）、解除後のエディタ初回表示（`editorDelta`）、絵文字ピッカー起動（`emojiDelta`: 必要なロケールのみ読み込み）、履歴・競合の初回起動（`historyDelta`）、Notion インポート起動（`notionDelta`）の各段階で必要なチャンクを分割ロードする。検証は `tests/production/design-staged-assets.spec.ts` で行う。
- **PWA precache 契約（SW 有効時）**: `apps/web/pwa.ts` / `apps/web/pwa-sw.ts` はオフライン動作要件を満たすため、Service Worker `install` 時に必須コア JS/CSS/woff2（`ja`・`en` の絵文字ロケールおよび編集・同期・履歴・インポートを含む）と静的シェル（`/`, `/icon.svg`, `/manifest.webmanifest`）を検証付き一時キャッシュ経由で `veylo-shell-<version>` キャッシュへ precache する（`/` には `<meta name="veylo-generation">` を刻印し、不完全な install や `text/html` 誤配信は拒否）。オンラインの端末承認で使う QR スキャナーと、他チャンクから参照されない非 `ja`/`en` 絵文字ロケールは `OPTIONAL_ASSETS` としてオンデマンド取得し、SHA-256 検証後に上限付き（`MAX_OPTIONAL_CACHE_ENTRIES = 8`）でキャッシュする。更新時は確定済みの世代から immutable `/assets/*` を探し、HTTP 状態・Content-Type・新世代の SHA-256 を再検証して再利用する。利用できない場合は HTTP キャッシュを許可して取得し、整合性不一致時のみ `cache: 'reload'` で再取得する。読み出し戦略は実測に基づき `cache-first` + `Cache` ハンドル再利用を維持する。
- **SW 更新 UI と回帰**: 更新通知は `DeviceApprovalBanner` と同じトークン体系の `AppUpdateBanner`（および閉じた後に設定画面から再開できる `SettingsUpdateAction`）を使用し、利用者の機密内容や内部エラー詳細を含めない固定文言のみを表示する。`tests/pwa/pwa.spec.ts` と `tests/pwa/sw-updates.spec.ts` では合成世代および実ビルド複数世代（`VEYLO_PWA_REAL_BUILDS`）を用いて、旧 SW 下での新 HTML 起動・オフライン化、2 世代以上の複数タブ切替・旧資産保持・連続更新・ロールバック、404 / HTML 誤配信 / 世代不一致、待機中の再編集・保存失敗延期・outbox 保持、強制終了・再開の回帰を検証する。
- **過去の実測値**: CSS Modules 移行時の基準比較結果・段階別チャンク実測値は [アセットサイズ比較記録](performance-history/2026-11-30-design-system-assets.md)、プリキャッシュ分割およびキャッシュ戦略比較の実測値は [PWA キャッシュ・起動計測記録](performance-history/2026-12-22-pwa-cache-launch.md) を参照する。
