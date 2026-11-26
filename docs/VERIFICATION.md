# 品質検証と実行記録

検証の選択・実行条件・結果の記録方法の正本です。実行コマンドは [package.json](../package.json)、テスト対象・カバレッジ基準は [vite.config.ts](../vite.config.ts)、E2E 設定は [playwright.config.ts](../playwright.config.ts)、PR の CI は [pr-tests.yml](../.github/workflows/pr-tests.yml) を参照してください。閾値や CI のコマンド列を転記しません。

## セットアップ

リポジトリのルートで `bun install --frozen-lockfile` を実行します。ブラウザ検証には `bun --bun node_modules/@playwright/test/cli.js install chromium`（Linux で必要に応じて `--with-deps`）とローカルポートを開ける環境が必要です。必要に応じて `bun run db:migrate` でローカル DB を準備します。Bun / Miniflare の開発・検証時の互換処理は [scripts/bun-compat.ts](../scripts/bun-compat.ts) に限定され、本番コードには含めません。

## 変更範囲別の検証

まず `git diff --name-only`、`git diff --cached --name-only`、PR なら `git diff --name-only origin/main...HEAD` で変更範囲を確認し、未追跡ファイルも `git status --short` で確認します。直接の呼出し元、共有契約、影響を受けるテストまで含め、複数行に該当する場合は検証を合算します。

| 変更範囲                                           | 反復中の検証                                 | 最終確認で追加する検証                                                                               |
| -------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 文書・探索設定のみ                                 | 差分・相対リンク・設定形式・除外対象を確認   | `git diff --check`、実装・品質設定が不変であることを確認                                             |
| Web UI / application                               | 関連 Browser Mode テスト、Lint・型検査       | 影響する UI / 状態 / 同期の回帰テスト、関連 E2E、必要に応じて本番ビルド・PWA                         |
| API / DB / sync / shared / auth / crypto / storage | 対象モジュールと利用側のテスト、Lint・型検査 | `bun run ci`、カバレッジ、関連 E2E、重要条件の変異・障害回復検証                                     |
| ビルド・PWA・デプロイ・依存・品質設定              | 該当する設定・スクリプトのテスト             | `bun run ci`、影響する Browser Mode / E2E / PWA、ビルド・dry-run・依存監査                           |
| 性能・通信量                                       | 同条件で変更前後を計測                       | [performance-verify Skill](../.agents/skills/performance-verify/SKILL.md) に従いローカルで計測・記録 |

ソース・テスト・品質設定の変更では `bun run lint`、`bun run lint:types`、`bun run typecheck`、`bun run check:structure` と `bun run test:mutation:check` を実行します。実装を変更した場合は最終確認で全体の `bun run test:coverage` も実行します。影響が広い、境界が変わる、または影響を限定できない場合は全体検証を選択します。暗号・認可・鍵管理・永続化・同期では正常系に加え失敗時のデータ保持、権限境界、回復を必ず確認します。

対象指定の例（既存コマンドを使用）:

```sh
bun run test --project node
bun run test --project browser
bun run test apps/web/src/application/pages/page-crdt.test.ts
bun run test packages/sync
bun run test:e2e tests/e2e/veylo-security.spec.ts
```

対象指定で実行件数がゼロの場合は成功扱いせず、対象パスとランナー設定を確認します。ファイル指定は依存先の全テストを自動選択する仕組みではありません。CI の全 Browser Mode テストと既存の品質基準は維持します。

## 全体検証・リリース

リリース前や広範囲の変更では、以下を実行します。実行できなかった項目と理由は明記します。

```sh
bun run ci
bun run test:coverage
bun run test:e2e
bun run test:pwa
bun run build
bun run deploy:check
bun audit
```

リリース前は `bun run test:mutation:targets`（または範囲指定の `bun run test:mutation`）も実行します。`bun run test:mutation:check` は重要変異104件と [mutator.accepted.json](../mutator.accepted.json) の一致検査であり、`bun run test:mutation:runner` は一致検査と不正な対象の拒否を検証します。いずれも変異の検出能力を検証したことにはなりません。E2E / PWA の前には起動中の dev / preview を終了してください。

## テストの役割とツール選定

- `bun run test` は [vite.config.ts](../vite.config.ts) の Vitest Projects 構成で、`node` プロジェクト（純粋関数、スキーマ、API/Server ルート、直接 Miniflare D1 を使う DB テスト）と `browser` プロジェクト（実 Chromium の Vitest Browser Mode による Web Crypto、IndexedDB、Web Locks、Yjs/BlockNote、UI、実ブラウザ `fetch` 検証）を分離して実行します。`test:coverage` は未読込の実装も含め、`coverage/index.html` と JSON を生成します。
- `test:cloudflare` は実 workerd / D1 / SQLite Durable Objects / R2 / WebSocket の永続化、冪等再送、Hibernation 復帰、端末失効を検証します。`test:deploy` はデプロイ処理、E2E は仮想 WebAuthn 認証器・D1・R2・実 UI、PWA は本番プレビューでオフライン再読込みを検証します。
- `test:mutation` は `@mizchi/mutator`（設定は [mutator.config.ts](../mutator.config.ts)、カスタム変異は [scripts/mutator/plugin.ts](../scripts/mutator/plugin.ts)、Browser Mode 用 setup は [scripts/mutator/browser-setup-plugin.ts](../scripts/mutator/browser-setup-plugin.ts)、等価判定は [mutator.accepted.json](../mutator.accepted.json)）を使用し、`.mutator/report` に結果を出力します。`bun run test:mutation:targets` は重要変異104件を `--only` で検証します。
- Browser Mode との互換性の理由から `scripts/mutator/browser-setup-plugin.ts` で Node 依存を置き換えています。`fast-check` の失敗は表示された `seed` と `path` で再現できます。CRDT の破損・切断・サイズ超過・欠落履歴・配信順序・同期回復は決定的テストでも確認します。暗号文・復号後のサイズ上限は現行の仕様・実装を参照し、生成テストは小さな有効ブロックに限定します。専用ファジング環境は [#19](https://github.com/kenshiro41/veylo/issues/19) の採用評価を参照してください。
- ツール選定の詳細、固定 seed の反例・互換性調査、当時の監査結果は [過去の検証記録（固定コミット）](https://github.com/kenshiro41/veylo/blob/347cfababcde149d7c6727810a5cdfbd4bf28ef9/docs/VERIFICATION.md) に保存されています。

## 継続的な品質管理

- 開発中・コミット前は必要なテストと `bun run check:static` を実行します。整形は `bun run format` でコミット前に適用し、PR CI はチェックのみを実行します。Git フックのインストールを前提としません。
- `bun run check:unused`（Knip）と `bun run check:duplicates`（jscpd）は未使用ファイル・公開シンボル・依存関係と重複コードの候補を検出します。導入時は個別に実行し、TanStack の生成ルート、Worker のエントリ、動的ロード、テスト・設定ファイル由来の検出結果を実際の参照関係と照合します。公開契約・暗号処理・独立したテストの意図的な重複も考慮し、候補を機械的に削除・共通化することは避けます。検出条件は [knip.json](../knip.json) と [.jscpd.json](../.jscpd.json) が正本です。
- 上記2ツールはルートの開発依存関係として管理し、週次・手動実行とリリース前に検査します。テストの重複は `bun run check:duplicates:tests` と [.jscpd-tests.json](../.jscpd-tests.json) で別に検出します。初回検出結果を確認するまでは、PR・自動デプロイの必須条件には含めません。重複率の上限は初回計測を確認してから設定します。
- 依存脆弱性は [dependency-audit.yml](../.github/workflows/dependency-audit.yml) により main の依存設定変更時と週次、および手動で検査します。main の週次・手動実行では整形を適用し、`bun run check:static` に成功してから、追跡済みファイルに差分がある場合のみ GitHub Actions bot が main にコミット・push します。ブランチ保護や競合で push が拒否された場合は失敗として扱い、強制 push は行いません。アドバイザリを検出した場合は影響と修正版を調査し、修正は通常のPRで行います。
- リリース候補のローカル検証は `bun run check:release` でまとめて実行できます。変異テストは独立した作業環境で別途実行し、性能に関係する変更は performance-verify Skill に従って同条件の変更前後を比較します。PR CI の重い検証は追加しません。

## テスト設計と障害注入

- 純粋な変換・境界条件は対象モジュールの隣で検証し、暗号は実 Web Crypto と独立した固定ベクトル、同期は実 IndexedDB と制御された通信を使う。API のルートテストで外部境界を置き換える場合、永続化や認可の契約は workerd の統合テストでも確認する。
- 復旧テストでは失敗の発生箇所を制御し、例外だけでなく保存済みデータ、履歴、outbox、カーソル、他の利用者への副作用と、再試行後の状態を確認する。生成テストでは実行回数と seed を明示し、暗号学的乱数自体の検証を除いて再現可能な入力を使用する。
- E2E は実ブラウザーでしか確認できない操作・端末間の動作に集中し、下位層で同じ条件を検証できる場合はそちらを優先する。失敗の隠蔽ではなく原因の解消を優先し、重い検証は変更範囲とリリース条件で選択する。

## 結果を記録する際の必須情報

- 対象の Git commit SHA / アプリ version / 実行日 / OS・Bun・Chromium 版
- コマンド・設定（件数、DB、認証器、環境変数）・成功/失敗/skip数・終了コード
- 実 Cloudflare 本番、ローカル workerd、モック、仮想認証器、実機 Passkey の区別
- 失敗の再現条件、既存 Issue との対応、新しく起票した Issue 番号
- セキュリティとデータ保持では失敗時の outbox・暗号文・カーソル・鍵世代も確認。機密情報や復号済み本文をログへ出力しない

過去の成功件数は現行版の合否を保証しません。実行結果は対応する PR・Issue・commit に記録し、未完了検証は [GitHub Issues](https://github.com/kenshiro41/veylo/issues) を正本とします。
