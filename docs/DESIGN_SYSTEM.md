# デザインシステム

## トークン

`apps/web/src/tokens.css` を共通トークンの正本とする。色は用途（paper、canvas、ink、muted、accent、line、wash、hover）で選び、ライト・ダークで同じ変数名を使う。文字サイズ・余白・角丸・境界線・フォーカス・レイヤーも共通変数から選ぶ。エディターの独立したテーマ境界も維持する。

## CSS Modules

新規コンポーネントのスタイルは同じ責務の `*.module.css` に置き、import したクラス名を JSX に指定する。グローバル CSS はリセット、トークン、外部ライブラリが所有する DOM に必要なスタイルに限定する。既存画面のグローバルクラスは後続 Issue で段階的に移行する。テストは生成クラス名ではなく role、accessible name、必要な場合は test ID を使用する。

開発用クラス名にはファイル名とローカル名を含め、本番用は識別子の先頭を固定して短いハッシュを用いる。CSS Modules の変換器と本番 CSS minifier は別の設定で管理する。外部 DOM のセレクタ、レスポンシブ、フォーカス表示、タッチ領域、reduced motion は移行時に維持する。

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
bun run test --project node scripts/css-modules.test.ts
bun run build
bun scripts/measure-web-assets.ts
VEYLO_PWA_TEST=1 bun run test:e2e tests/e2e/design-baseline.spec.ts --reporter=html
```

計測スクリプトのファイル別バイト数と E2E の loaded-assets 添付を突き合わせ、初期表示とエディター追加取得の合計をそれぞれ記録する。テストはサービスワーカーを無効化してプリキャッシュ取得と画面取得を分離する。比較では同一条件を維持する。

計測値および検証結果は未取得。検証完了までは基準値として扱わない。
