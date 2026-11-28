# デザインシステム

## トークン

`apps/web/src/tokens.css` を共通トークンの正本とする。色は用途（paper、canvas、ink、muted、accent、line、wash、hover）で選び、ライト・ダークで同じ変数名を使う。文字サイズ・余白・角丸・境界線・フォーカス・レイヤーも共通変数から選ぶ。エディターの独立したテーマ境界も維持する。共通UIとエディターは同じトークンを参照する。状態は `accent`、`wash`、`hover`、`focus-ring`、`focus-offset` を使用する。

## 共通 UI

ボタンはネイティブ HTML、ダイアログ・検索付き選択・ツールチップ・ポップオーバーは Ariakit を利用する。タグの追加・検索は日本語表示を維持する。単純な操作にはネイティブ HTML を優先し、画面固有のスタイルは後続の画面刷新で整理する。

## CSS Modules

共通 UI は `apps/web/src/ui/primitives/` に置き、コンポーネントと対応する `*.module.css` を同じディレクトリに配置する。機能固有の実装・スタイルはその機能のディレクトリに置く。import したクラス名を JSX に指定する。グローバル CSS はリセット、トークン、外部ライブラリが所有する DOM に必要なスタイルに限定する。既存画面のグローバルクラスは後続 Issue で段階的に移行する。テストは生成クラス名ではなく role、accessible name、必要な場合は test ID を使用する。

開発用クラス名にはファイル名とローカル名を含め、本番用は識別子の先頭を固定して短いハッシュを用いる。CSS Modules は PostCSS 変換を使用し、本番 CSS 圧縮には Lightning CSS を使用する。外部 DOM のセレクタ、レスポンシブ、フォーカス表示、タッチ領域、reduced motion は移行時に維持する。

## 検証とサイズ基準

Issue #91 の変更前のコミットと変更後を、それぞれ同じ Bun・依存ロック・環境変数で通常の本番ビルドを実行して比較する。性能プロファイル専用ビルドは通常の配信サイズ比較に用いない。

- dist/client の JS・CSS ファイルの raw、gzip、Brotli バイト数と合計を記録する。
- HTML からの初期ロードと動的 import を含むエディター読み込みを区別し、ブラウザのネットワーク記録で実際の取得対象を特定する。
- 独立した再ビルド、SSR とクライアントのクラス対応、異なるモジュール間の衝突を検査する。
- 架空データでライト・ダークおよびモバイル・デスクトップのスクリーンショットを比較する。

現行の基準コミットは `f0ea97e0b06136b880820e3112d061c6b9c0d58e`。基準側には計測用スクリプトと E2E のみをコピーして、実装は変更せず実行する。

```sh
bun run format
bun run check:static
bun run test --project node scripts/css-modules.test.ts scripts/css-modules-build.test.ts
bun run build
bun scripts/measure-web-assets.ts
VEYLO_PWA_TEST=1 bun run test:e2e tests/e2e/design-baseline.spec.ts --reporter=html
```

計測スクリプトのファイル別バイト数と E2E の loaded-assets 添付を突き合わせ、初期表示とエディター追加取得の合計をそれぞれ記録する。テストはサービスワーカーを無効化してプリキャッシュ取得と画面取得を分離する。比較では同一条件を維持する。

実際の Vite 開発変換と client/SSR 成果物は `scripts/css-modules-build.test.ts` で確認する。フルアプリの独立した本番ビルド間では、全変換環境のクラス名の記録を集約し、実際の client CSS/JS と照合する。次のコマンドは同一コミットで実施する（変更前後のサイズ比較とは別の検証）。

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

計測値および検証結果は未取得。検証完了までは基準値として扱わない。
