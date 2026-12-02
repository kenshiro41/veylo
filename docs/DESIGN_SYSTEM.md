# デザインシステム

## トークン

`apps/web/src/tokens.css` を共通トークンの正本とする。色は用途（paper、canvas、ink、muted、accent、line、wash、hover）で選び、ライト・ダークで同じ変数名を使う。文字サイズ・余白・角丸・境界線・フォーカス・レイヤーも共通変数から選ぶ。エディタの独立したテーマ境界は BlockNote の `data-color-scheme` を利用する。共通 UI とエディタは同じトークンを参照し、BlockNote の既定テーマより優先されるセレクタで色を対応付ける。状態は `accent`、`wash`、`hover`、`focus-ring`、`focus-offset` を使用する。装飾的な区切りや面の境界には `line`、入力欄やボタンなど操作部品の識別に必要な境界には `control-line` を用いる。ダークテーマでは操作部品の境界・フォーカスと隣接色のコントラスト比 3:1 以上を確保する。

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

単一選択は SearchSelect、タグの複数選択・追加は TagSelect、入力ラベルは Field、確認を伴うモーダルは Dialog（起点が非表示になる画面遷移では、パネルの寿命を包含する所有者が現在の復帰先を参照する `finalFocus` を指定）、補足説明には IconTooltip を利用する。ネイティブ input を Field に組み合わせる。復旧キー入力は RecoveryKeyField を使い、必須・任意・無効化の条件と秘密値の所有・破棄は各フォームが担当する。独立した共通 Menu は存在する場合にカタログへ追加する。

Story のデータは架空の値とローカル状態に限定する。認証・ストレージ・同期・ネットワークへの接続は行わない。Autodocs と a11y パネルは単体の確認、Storybook 用 Playwright はカタログの実際の描画・テーマ・操作・axe の検証を担当する。アプリの状態遷移や統合操作は既存 Browser Mode / E2E を正本とし、同じケースを Story に網羅的に複製しない。PR 標準 CI には Storybook 検証を含めず、カタログ変更時に上記コマンドと関連テスト・本番ビルドを個別に実行する。

本番への混入確認では、Storybook のビルド前後の通常の本番ビルドで `apps/web/dist/client` の JS / CSS と PWA 資産を比較し、Storybook の静的成果物やランタイムが含まれないことを確認する。

## CSS Modules

共通 UI は `apps/web/src/ui/primitives/` に置き、コンポーネントと対応する `*.module.css` を同じディレクトリに配置する。機能固有の実装・スタイルはその機能のディレクトリに置く。import したクラス名を JSX に指定する。グローバル CSS はリセット、トークン、外部ライブラリが所有する DOM に必要なスタイルに限定する。グローバルクラスは `.app` / `.dark`・`.veylo-editor` などのテーマ境界および外部ライブラリ DOM に限定する。テストは生成クラス名ではなく role、accessible name、必要な場合は test ID を使用する。

開発用クラス名にはファイル名とローカル名を含め、本番用は識別子の先頭を固定して短いハッシュを用いる。CSS Modules は PostCSS 変換を使用し、本番 CSS 圧縮には Lightning CSS を使用する。外部 DOM のセレクタ、レスポンシブ、フォーカス表示、タッチ領域、reduced motion を維持する。

## 検証とサイズ基準

配信サイズを比較する場合は、変更前後のコミットを同じ Bun・ブラウザ・環境変数で通常の本番ビルドを実行して計測する。依存関係は各コミット自身のロックファイルを使用する。性能プロファイル専用ビルドは通常の配信サイズ比較に用いない。

- `dist/client` の JS・CSS ファイルの raw、gzip、Brotli バイト数と合計を記録する。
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
bun scripts/measure-web-assets.ts apps/web/dist/client initial.json editor.json
```

`initial` は初期画面、`editorJourney` は新規ローカル保管庫の作成と編集画面まで、`additional` は後者で取得した資産から前者の集合を除いたものを表す。追加分は認証・作成フローを含むため、エディタ単体のサイズとは区別する。各ファイルの圧縮後サイズを合計した値であり、実際の HTTP 転送量ではない。テストでは Service Worker を無効化するため、PWA のプリキャッシュ転送と更新は別途検証する。比較では同一条件を維持する。

実際の Vite 開発変換と client/SSR 成果物は `scripts/css-modules-build.test.ts` で確認する。フルアプリの独立した本番ビルド間では、全変換環境のクラス名の記録を集約し、実際の client CSS/JS と照合する。

```sh
audit_dir="$(mktemp -d)"
VEYLO_CSS_MODULES_AUDIT="$audit_dir/first.jsonl" bun run build
cp -R apps/web/dist/client "$audit_dir/first-client"
rm -rf apps/web/dist
VEYLO_CSS_MODULES_AUDIT="$audit_dir/second.jsonl" bun run build
bun scripts/verify-css-build.ts "$audit_dir/first.jsonl" "$audit_dir/first-client" \
  "$audit_dir/second.jsonl" apps/web/dist/client
```

監査ファイルは絶対パスの新規ファイルを使用し、配信ディレクトリの外に置く。異なる環境間の衝突、同一クラスの不一致、再ビルド間のクラス対応と成果物の差異を検査する。

### 段階別ロード・遅延読み込みと PWA プリキャッシュ契約

- **遅延読み込み契約（SW 無効時）**: ロック画面初期表示（`lockedGate`）、解除後のエディタ初回表示（`editorDelta`）、絵文字ピッカー起動（`emojiDelta`: 必要なロケールのみ読み込み）、履歴・競合の初回起動（`historyDelta`）、Notion インポート起動（`notionDelta`）の各段階で必要なチャンクを分割ロードする。検証は `tests/production/design-staged-assets.spec.ts` で行う。
- **PWA precache 契約（SW 有効時）**: `apps/web/pwa.ts` はオフライン動作要件を満たすため、Service Worker `install` 時に `dist/client` の全 JS/CSS と静的シェル（`/`, `/icon.svg`, `/manifest.webmanifest`）を `veylo-shell-<version>` キャッシュへ precache する。したがって、絵文字ロケールや Notion インポートが利用時のみネットワーク取得となるのは SW 無効時の通常ロードに限られる。更新時は変更のない immutable `/assets/*` で HTTP キャッシュが再利用され得る。
- **SW 更新回帰**: `tests/pwa/pwa.spec.ts` では合成世代（CSS ファイル名・マーカーを変更し `renderServiceWorker` で生成）を用いて SW 更新・controller 切り替え・旧 `veylo-shell-*` キャッシュ削除・新 CSS 適用・オフライン解除の回帰を検証する。実リリース成果物間の互換更新確認はベースブランチと対象コミットの各本番ビルドを用いて別途検証する。
- **過去の実測値**: CSS Modules 移行時の基準比較結果・段階別チャンク実測値・precache 総量は [アセットサイズ比較記録](performance-history/2026-11-30-design-system-assets.md) を参照する。
