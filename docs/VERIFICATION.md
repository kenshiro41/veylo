# 品質検証と実行記録

検証の選択・実行条件・結果記録の正本です。各設定の正本は次のファイルとし、閾値や CI コマンド列は本書へ転記しません。

- 実行コマンド: [package.json](../package.json)
- テスト対象・カバレッジ基準: [vite.config.ts](../vite.config.ts)
- E2E 設定: [playwright.config.ts](../playwright.config.ts)
- PR の CI: [.github/workflows/pr-tests.yml](../.github/workflows/pr-tests.yml)

## セットアップ

リポジトリのルートで依存関係を導入します。ブラウザ検証には Chromium の導入とローカルポートを開ける環境が必要です。必要に応じてローカル DB マイグレーションを適用します。

```sh
bun install --frozen-lockfile
bun --bun node_modules/@playwright/test/cli.js install chromium # Linux では必要に応じて --with-deps
bun run db:migrate
```

Bun / Miniflare の開発・検証用互換処理は [scripts/bun-compat.ts](../scripts/bun-compat.ts) に限定し、本番コードには含めません。Knip のルート設定では Bun 組み込みの `undici` シムと、ビジュアル環境の照合に使う OS の Fontconfig コマンド `fc-match` のみを依存・バイナリ検出の例外とします。Bun の互換処理を削除する際は `undici` の例外も削除します。

## 変更範囲別の検証

まず `git diff --name-only`、`git diff --cached --name-only`（PR では `git diff --name-only origin/main...HEAD`）および `git status --short` で変更範囲を確認します。直接の呼び出し元・共有契約・影響を受けるテストまで含め、複数行に該当する場合は検証を合算します。

| 変更範囲                                           | 反復中の検証                                 | 最終確認で追加する検証                                                                               |
| -------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 文書・探索設定のみ                                 | 差分・相対リンク・設定形式・除外対象を確認   | `git diff --check`、実装・品質設定が不変であることを確認                                             |
| Web UI / application                               | 関連 Browser Mode テスト、Lint・型検査       | 影響する UI / 状態 / 同期の回帰テスト、関連 E2E、必要に応じて本番ビルド・PWA                         |
| API / DB / sync / shared / auth / crypto / storage | 対象モジュールと利用側のテスト、Lint・型検査 | `bun run ci`、カバレッジ、関連 E2E、重要条件の変異・障害回復検証                                     |
| ビルド・PWA・デプロイ・依存・品質設定              | 該当する設定・スクリプトのテスト             | `bun run ci`、影響する Browser Mode / E2E / PWA、ビルド・dry-run・依存監査                           |
| 性能・通信量                                       | 同条件で変更前後を計測                       | [performance-verify Skill](../.agents/skills/performance-verify/SKILL.md) に従いローカルで計測・記録 |

### 必須チェックと対象指定

- ソース・テスト・品質設定を変更した場合は、`bun run lint`、`bun run lint:types`、`bun run typecheck`、`bun run check:structure`、`bun run test:mutation:check` を実行します。
- 実装を変更した場合は、最終確認で全体の `bun run test:coverage` を実行します。影響が広い、境界が変わる、または影響を限定できない場合は全体検証を選択します。
- 暗号・認可・鍵管理・永続化・同期の変更では、正常系に加え、失敗時のデータ保持・権限境界・回復動作を必ず確認します。

```sh
bun run test --project 'node*'
bun run test --project 'browser*'
bun run test:projects
bun run test:doctor --project node
bun run test:doctor --project browser-packages
bun run test apps/web/src/application/pages/page-crdt.test.ts
bun run test packages/sync
bun run test:e2e tests/e2e/veylo-security.spec.ts
```

対象指定で実行件数が 0 件の場合は成功扱いとせず、対象パスとランナー設定を確認します。ファイル指定は依存先の全テストを自動選択する仕組みではありません。CI の全 Browser Mode テストと既存の品質基準を維持します。

## 全体検証・リリース

リリース前や広範囲の変更では `bun run check:release` を実行します。実行できなかった項目がある場合は項目と理由を明記します。E2E / PWA 実行前には起動中の dev / preview サーバーを終了してください。

ローカルの E2E・アクセシビリティは dev サーバー（`playwright.config.ts`）で実行します。PR CI では機能 E2E（`editor-style*.spec.ts` および `editor-cross-browser.spec.ts` を含む）・アクセシビリティをローカル D1 の移行とビルド後の本番 Preview（`playwright.functional-preview.config.ts`）で実行し、Vite dev サーバー固有の変換・HMR 経路の確認として `editor-style` の dev ジョブも維持します。本番プレビュー専用の PWA・視覚比較・アセット検証は `test:release:preview` で同じビルドを用いて実行します。一括検証の最後の deploy dry-run もそのビルドを使用します。単独で実行する `test:pwa`、`test:visual`、`deploy:check` は引き続きそれぞれビルドを行います。

PQ PWA のオフライン検証では、PQ review build を隔離先へ一度だけ作成してから通常ビルドを行い、classic/PQ の両方を指定して対象テストを実行します。PQ 成果物は `apps/web/.cloudflare/pq-test/output` に出力され、通常の deploy output から分離されます。

```sh
bun run build --config vite.pq-test.config.ts --mode pq-review
bun run build
classic="$PWD/apps/web/.cloudflare/output/v1/workers/default/assets"
pq="$PWD/apps/web/.cloudflare/pq-test/output/v1/workers/default/assets"
VEYLO_PWA_REAL_BUILDS="$classic,$classic,$pq,$pq" VEYLO_PWA_CLIENT_DIR="$pq" bun run test:preview --project=pwa tests/pwa/pwa-launch.spec.ts tests/pwa/sw-updates.spec.ts --grep 'warm SW reload|precache budget|defers update' --workers=1
```

リリース前は `bun run test:mutation:targets`（または範囲指定の `bun run test:mutation`）も実行します。`bun run test:mutation:check` は [mutator.config.ts](../mutator.config.ts) に対する[重要変異](../scripts/mutator/targets.ts)と [mutator.accepted.json](../mutator.accepted.json) の一致検査、`bun run test:mutation:runner` は一致検査・不正対象の拒否検査・合否判定契約の単体検査であり、いずれも変異の検出能力そのものを検証するものではありません。`bun run test:mutation:targets` は `Killed` または根拠を登録した等価判定（`mutator.accepted.json`）のみを合格とし、`Timeout`・`RuntimeError`・`CompileError`・`NoCoverage`・未実行・欠落・古いレポートによる偽の成功を拒否します。

## テストの役割とツール選定

| 種別 / コマンド                 | 対象と役割                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run test` (`node*`)        | 純粋関数、スキーマ、API / Server ルート、直接 Miniflare D1 を使う DB テスト（[vite.config.ts](../vite.config.ts) の Vitest Projects 構成）                                                                                                                                                                                                                                                                                                                                                                                                                |
| `bun run test` (`browser*`)     | 実 Chromium（Vitest Browser Mode）による Web Crypto、IndexedDB、Web Locks、Yjs / BlockNote、UI、実ブラウザ `fetch` の検証                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `bun run test:pq`               | `pq-review` の暗号ベクトル・移行 API・共有鍵更新と、Chromium / WebKit / Firefox の端末移行・個人履歴・バックアップ検証。Playwright の 3 ブラウザを事前にインストールする。                                                                                                                                                                                                                                                                                                                                                                                |
| `bun run test:coverage`         | 未読み込みの実装も含めてカバレッジを計測し、`coverage/index.html` と JSON を生成                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `bun run test:cloudflare`       | 実 workerd / D1 / SQLite Durable Objects / R2 / WebSocket における永続化・冪等再送・Hibernation 復帰・端末失効の検証                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `bun run test:deploy`           | デプロイスクリプトと設定生成の検証                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `bun run test:e2e`              | 仮想 WebAuthn 認証器・D1・R2・実 UI を用いた操作・端末間フローの検証                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `bun run test:pwa`              | 本番プレビューにおける CSP・API ルーティング・オフライン再読み込みの検証                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `bun run test:mutation:targets` | `@mizchi/mutator`（設定: [mutator.config.ts](../mutator.config.ts)、カスタム変異: [scripts/mutator/plugin.ts](../scripts/mutator/plugin.ts)、Bun 互換ラッパー: [scripts/mutator/cli.ts](../scripts/mutator/cli.ts)、Browser Mode 用 setup: [scripts/mutator/browser-setup-plugin.ts](../scripts/mutator/browser-setup-plugin.ts)、等価判定: [mutator.accepted.json](../mutator.accepted.json)、厳格ゲート: [scripts/mutator/gate.ts](../scripts/mutator/gate.ts)）で[重要変異](../scripts/mutator/targets.ts)を `--only` 検証し、`.mutator/report` へ出力 |

- Bun 1.5.0 の `node:module` に `findPackageJSON` が未実装のため、`scripts/mutator/cli.ts` で `@mizchi/mutator-vitest` の `runtime` を最小限に補完しています。Browser Mode との互換性を保つため、`scripts/mutator/browser-setup-plugin.ts` で `@mizchi/mutator-vitest` の Node 依存 setup を置き換えています。等価変異の登録は公式 CLI（`bun run test:mutation accept <key> --reason ...`）を使用します。
- `fast-check` の失敗は出力される `seed` と `path` で再現できます。CRDT の破損・切断・サイズ超過・欠落履歴・配信順序・同期回復は決定的テストでも確認します。暗号文・復号後のサイズ上限は現行の仕様・実装を参照し、生成テストは小さな有効ブロックに限定します。専用ファジング環境の評価は [#19](https://github.com/kenshiro41/veylo/issues/19) を参照してください。
- ツール選定の詳細、固定 seed の反例・互換性調査、当時の監査結果は [過去の検証記録（固定コミット）](https://github.com/kenshiro41/veylo/blob/347cfababcde149d7c6727810a5cdfbd4bf28ef9/docs/VERIFICATION.md) に保存されています。

## 継続的な品質管理

- **日常・コミット前**: 必要なテストと `bun run check:static` を実行します。整形は `bun run format` でコミット前に適用します。`check:static` と PR CI は静的検証と独立したテストを並列実行し、選択した検証の成功を集約ゲートで要求します。PR CI は文書・開発環境の説明用設定・定期コード分析の設定のみの変更でも整形を検査し、変更パスに応じて静的検査と各テスト群を選択します。未使用・重複検査は週次・手動・リリース前に行います。共有実装・設定・SQL・テスト補助・分類できないコード変更では Vitest、変異対象の事前検査、実 workerd、セキュリティ検査をまとめて実行します。独立したデプロイや性能レポートの補助コードは関連検査を選択します。Playwright 専用の spec・fixture・視覚比較基準、Storybook、Playwright 設定、視覚比較・アセット計測スクリプト、Drizzle の移行メタデータのみの変更では静的検査を行い、runtime・デプロイ検査を省略します。共有テスト補助や Vitest 対象はこの除外に含めません。本番公開を伴わないテスト・補助コードの変更でも、対応する検査を PR で実行します。比較できない場合は検査を省略しません。Workflow・ローカル Action・CI 補助スクリプト・actionlint 設定の変更時は変更判定の回帰テストと actionlint、manifest・lockfile または Bun の依存設定の変更時は脆弱性監査も行います。manifest と lockfile の整合性は frozen install で検証します。Git フックのインストールを前提としません。
- GitHub Actions の定義・ローカル Action・actionlint 設定・検証スクリプトを変更する場合は、PR 作成前に Linux x64/ARM64 のリポジトリルートで下記のローカル検証を実行します。`actionlint` は `pr-tests.yml` 内の検証ジョブで実行します（独立した `workflow-validation.yml` は撤去済み）。公式リリースの固定バージョン・アーキテクチャ別 SHA-256 を照合し、`.github/actionlint.yaml` の限定例外を適用します。ローカルでは `RUNNER_OS=Linux RUNNER_ARCH=X64 bash .github/ci/actionlint.sh`（ARM64 は `ARM64`）で同じ検証を実行できます（公式リリースを取得できるネットワーク接続が必要です）。Browser Mode は headless Chromium を使用するため、PR CI では専用のブラウザ格納先に headless shell と OS 依存を導入します。ローカルの E2E・視覚比較のセットアップは変更しません。
- **未使用・重複検査**: `bun run check:unused`（Knip、設定: [knip.json](../knip.json)）、`bun run check:duplicates`（jscpd、設定: [.jscpd.json](../.jscpd.json)）、`bun run check:duplicates:tests`（設定: [.jscpd-tests.json](../.jscpd-tests.json)）をルートの開発依存として管理し、週次・手動実行およびリリース前に検査します。
  - TanStack の生成ルート・Worker エントリ・動的ロード・テスト/設定ファイル由来の検出結果は実際の参照関係と照合します。公開契約・暗号処理・独立したテストの意図的な重複を考慮し、機械的な削除・共通化は避けます。
  - 初回検出結果を確認するまで PR・自動デプロイの必須条件には含めず、重複率の上限も初回計測を確認してから設定します。
- **定期監査**: [dependency-audit.yml](../.github/workflows/dependency-audit.yml) により、`main` の依存設定変更時・週次・手動実行で脆弱性を検査します。`main` の週次・手動実行では静的チェック（整形検査を含む）を行います。定期検査は読み取り専用とし、検出された問題は通常の PR で修正します。
- **PR の自動修正**: `main` 宛ての同一リポジトリ内の PR では、検証に先立ち固定された PR head の SHA に対して、静的チェックの対象変更がある場合は安全な lint 修正を適用し、その後に整形します。比較不能時や再実行時は lint 修正も実施します。変更パス判定・自動修正・push の制御スクリプトは workflow と同じ固定 SHA から作業ツリー外に取り出し、PR head の内容に依存せず実行します。必須検査は別の読み取り専用 job で合成 merge commit に対して実施し、依存パッケージのダウンロードキャッシュのみを共有します。lint の提案修正・危険な修正は対象外とし、自動修正できない違反は最終リビジョンの読み取り専用検査で判定します。追跡済みファイルに差分があれば head ブランチにのみコミット・push し、旧リビジョンの必須検査は成功させず、新しい PR CI で検証します。自動修正に差分がなければ同じ PR CI で検証を続けます。`main` への直接 push は行いません。lockfile の変更は自動修正コミットに含めず、検出時は失敗とします。fork・Dependabot・`main` 以外を base とする PR は検査のみとし、自動修正コミットは固定 SHA の直接の子に限定し、明示的な SHA lease でリモートの一致を原子的に検証します。ブランチの削除・巻き戻し・並行更新や保護による拒否時は失敗とし、強制上書きは行いません。完全自動で新しい PR CI を起動するには、対象リポジトリだけに Contents: write を許可した GitHub App を設定し、Actions の変数 `FORMAT_APP_CLIENT_ID` とシークレット `FORMAT_APP_PRIVATE_KEY` を登録します。未設定時は `GITHUB_TOKEN` を使用し、新しい PR CI の承認が必要です。Workflow ファイルへの書き込みが権限で拒否された場合は手動で修正します。
- **リリース候補**: Workers Builds による main の自動公開を維持します。全検証が必要なリリース候補はマージ前に `release-candidate` ラベルを付け、同一候補の全 CI 成功を確認します。通常 PR は差分に応じた `native-required` の実成功を要求し、main の厳格な必須チェック設定で検証済み変更の統合を制御します。検証後に候補の内容が変わった場合は改めて検証します。変異テストは独立した作業環境で別途実行し、性能関連の変更は [performance-verify Skill](../.agents/skills/performance-verify/SKILL.md) に従って同条件で変更前後を比較します。PR CI では E2E・全カバレッジ・重要変異テストを常時実行せず、変更に対応する検査を選択します。

## テスト設計と障害注入

- Web、crypto、storage、sync、tests 配下の実ブラウザ固有 API に依存しないテストは `*.node.test.ts` とし、Node project で実行します。Web の `src` 全体（`routes` を含む）では `server.test.ts` と `*.node.test.{ts,tsx}` を Node、それ以外の `*.test.{ts,tsx}` を Browser Mode で実行します。crypto、storage、sync、tests のその他の `*.test.ts` は Browser Mode で実行します。API client の fetch stub と通信制御・wire schema のテストは Node project で実行し、実ブラウザでの通信は統合テストと E2E で検証します。Node 対象は Browser Mode から除外し、実ブラウザ固有の保証をモックによって置換しません。
- 非分離は [明示的なファイル一覧](../scripts/vitest-projects.ts) に登録したテストだけに限定します。新規テストは `node-isolated` / `browser` で分離して実行し、モジュールモック・グローバル変更・タイマー・DB 等の共有状態、依存モジュールの副作用と後始末を確認し、通常実行と順序を変えた反復実行の両方で安全性を確認してから opt-in します。既存 opt-in ファイルの変更でこの条件が崩れた場合も一覧から除外します。`bun run test:projects` は CI で Vitest の実際の探索結果と対象集合・分類を比較し、欠落・重複・無効な opt-in を拒否します。Mutation 実行ではファイル単位の計測を保持するため全プロジェクトを分離します。

`bun run ci` は API の実署名・認可の永続化境界を検証する `test:security-audit` と、性能レポートの集計・失敗時出力を検証する `test:performance:report` も実行します。

- 純粋な変換と境界条件は対象モジュールの隣で検証します。暗号は実 Web Crypto と独立した固定ベクトル、同期は実 IndexedDB と制御された通信を使います。API ルートテストで外部境界を置き換える場合も、永続化や認可の契約は workerd の統合テストで確認します。
- 復旧テストでは失敗の発生箇所を制御し、例外だけでなく保存済みデータ・履歴・outbox・カーソル・他利用者への副作用・再試行後の状態を確認します。
- 生成テストでは実行回数と `seed` を明示し、暗号学的乱数自体の検証を除いて再現可能な入力を使用します。
- E2E は実ブラウザでしか確認できない操作・端末間の動作に集中し、下位層で同じ条件を検証できる場合は下位層を優先します。失敗の隠蔽ではなく原因の解消を優先し、重い検証は変更範囲とリリース条件で選択します。

### 全テスト共通の品質規約

UT・Integration・Browser Mode・E2E・PWA・Storybook・a11y・visual・property-based・mutation・検証スクリプトに共通する判断基準です。静的検証ルールと適用範囲・例外の正本は [.oxlintrc.json](../.oxlintrc.json) とし、構文だけでは判定できない意味上の妥当性はレビューで確認します。

- **振る舞い単位の構造**: 入力・操作・期待結果を明示し、1 ケース 1 振る舞いを基本とします。契約が異なる検証は分離し、同一契約の複数入力はデータ駆動で独立したケースとして表現します。Vitest のパラメータ化テスト（`apps/`・`packages/`・`tests/`）は `test.for` / `it.for`（および `describe.for` / `suite.for`）に統一し、タイトルに入力やケース識別子を含めます（状態遷移・一連のシナリオ検証ループは維持します）。`scripts/**/*.test.ts` の `bun:test` テストは Vitest 対象外であり、`@types/bun@1.5.0` の型定義に `test.for` が未収録のため `test.each` を維持します。
- **期待値の独立性と確実な実行**: 期待値は仕様から独立して定義し、事前条件も検証して意図したケースが無条件に実行される構造にします。テスト本体では条件付きアサーション・`try/catch` による例外検証・分岐ロジックを排除し、例外検証は `expect(...).toThrow()` / `rejects.toThrow()`、型の絞り込みは Vitest 標準の `assert()`、テスト終了時の後始末は `onTestFinished()` または `afterEach()` へ統一します。モック応答やテストデータ生成で分岐が必要な場合は、テスト本体の外にヘルパー関数として抽出します。
- **決定的な非同期待機**: 完了通知・観測可能な状態・制御された時計を使用します。時間経過そのものが契約の場合（debounce 後の非発生確認など）は制御された経過時間と観測区間を用い、負の検証を即時成功する `poll` に置き換えません。
- **独立性と失敗の伝播**: 実行順・共有状態・時計・乱数・環境への暗黙依存を避け、非同期処理・モック・fixture の予期しない失敗を伝播させ、成功・失敗のどちらでも後始末を保証します。`skip` / `retry` を用いる場合は対象と理由を明示します。
- **契約に対する十分性と利用者視点**: アサーションはエラー種別・副作用・異常時の不変条件を含め契約に対して具体的かつ必要十分にします。可読性を保てる共通化と独立した fixture を用い、UI は利用者が認識・操作する要素を優先します（幾何・visual・内部状態など契約上必要な検証は維持します）。
- **検出力と静的検証の役割分担**: 暗号・認可・データ保全・同期・競合・復旧の検出力と既存のカバレッジ・変異方針を維持します。`only` / 無効化・重複タイトル・未待機 `poll`・アサーション欠落に加え、`vitest/no-conditional-expect` と `vitest/no-conditional-in-test` を Oxlint の `vitest` プラグインで、プロジェクト内モジュールを一切 import しない `*.test.ts(x)` をカスタムルール `veylo/require-project-import-in-test`（[scripts/oxlint-veylo-plugin.mjs](../scripts/oxlint-veylo-plugin.mjs)）で強制し、`valid-expect`（誤検出が多いルール）や意味上の妥当性はレビューに委ねます。`scripts/**` 配下は既存の lint 除外範囲のまま別途管理し（`bun:test` の `test.each` 残存も `@types/bun@1.5.0` が `test.for` 未宣言のため許容）、正当な実行時環境条件の `skip` や事前登録した Promise の拒否検証（`UnhandledPromiseRejection` 回避）を維持します。
- **ツール・依存ライブラリ自体のテスト回避（静的検知外の判断基準）**: AST では薄いラッパー経由で実質ライブラリ挙動だけを検証するケースを機械判定できないため、次の基準でレビュー・整理します。
  - **書かないテストの例**: `Bun.Glob` や `URL` などランタイム組み込み API 自体のパターン一致確認、Valibot のプリミティブ型定義（`v.string()` 等）単体の成否確認、Web Crypto・Dexie・Yjs の仕様通りの基本動作のみをなぞるテスト。
  - **書くべきテストの例**: プロジェクト固有の境界値・拒否条件（サイズ上限・文字種・改ざん AAD・不正スキーマ）、複数コンポーネント連携時の不変条件（暗号化と永続化・同期の整合性、fail-closed での障害回復）、設定やスクリプトが本リポジトリの契約（除外パス・上限値・失敗終了コード）を満たす検証。

## UI 回帰とアクセシビリティ

- Playwright は責務別ディレクトリと project で選択します。開発サーバーは `playwright.config.ts` の `e2e`（`tests/e2e/`）、`e2e-webkit`、`e2e-firefox`、`accessibility`（`tests/accessibility/`）、本番 Preview の機能 E2E・クロスブラウザ・アクセシビリティは `playwright.functional-preview.config.ts`、本番 Preview 専用の検査は `playwright.preview.config.ts` の `pwa`（`tests/pwa/`）、`visual`（`tests/visual/`）、`production`（`tests/production/`）を使います。専用 fixture・snapshot は同じディレクトリに置き、複数 suite で使用する browser fixture は `tests/fixtures/browser/` に置きます。`bun run test:e2e` / `bun run test:e2e:webkit` / `bun run test:e2e:firefox` / `bun run test:ui:a11y` / `bun run test:pwa` / `bun run test:visual` / `bun run test:production` を個別に実行できます。Preview のビルド済み成果物を再利用する場合は `bun run test:preview --project=<name>`、全 Preview suite は `bun run test:release:preview` で実行します。suite の選択は config/project で行い、環境変数による spec の skip や失敗を隠す `retries` に依存しません。Visual の既存基準画像と環境 manifest は維持し、PR / Preview 実行では `updateSnapshots: "none"` を強制して不要な全面スナップショット更新を行いません。PR CI の対象変更時は全 project の `--list` でテスト探索を確認します。

- Browser Mode の `ui.fixture.ts` と Playwright の `tests/fixtures/browser/veylo.fixture.ts` を各ランナーの保管庫作成・後始末の正本とします。設定のタブ操作、入力エラー、削除・復元等は既存 Browser Mode、レスポンシブ・オフライン・エディタの操作は既存 E2E と `editor-style` を利用します。設定ダイアログのフォーカス循環と axe の画面監査は実ブラウザテストで検証します。エディタのサンプルデータ（`editor-style.fixture.ts`）は Node 側で生成した暗号化バックアップを実 UI から復元する本番 Preview 互換方式とし、本番プレビューで開発モジュールをロードしません。

### ブラウザ責務分離・PWA・自動検証境界

| エンジン / 実行面                                                | 担当責務                                                                                                                                                                                                                                                                                                                                              | 検証対象                                                                                                                 |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Chromium（本番 Preview / Dev / Vitest Browser Mode / Storybook） | 主要フルマトリクス。仮想 WebAuthn（CDP）、複数端末・共有認可、Service Worker 世代更新・オフライン（`tests/pwa/`）、視覚比較（`tests/visual/`）、axe-core（`tests/accessibility/`）、アセット計測（`tests/production/`）、Storybook カタログ（`apps/web/storybook/catalog.spec.ts`）、暗号認証済み未信頼 CRDT の XSS 回帰（`editor-crdt-xss.test.ts`） | `e2e`、`accessibility`、`pwa`、`visual`、`production`、`test:storybook`、`test`                                          |
| WebKit（Playwright WebKit）                                      | Safari / iPhone standalone PWA 相当のレイアウト・`visualViewport`・疑似 Safe Area・16px 自動ズーム抑止・IME 変換ガード・ピンチ拡大誤検知防止・オフラインドック操作、および CDP 非依存のエディタ基本操作・表・添付プレビュー・保存/再起動・Viewer・危険 URL/外部メディア遮断                                                                           | `e2e-webkit`（`mobile-viewport-safe-area.spec.ts`、`editor-cross-browser.spec.ts`）                                      |
| Firefox（Playwright Firefox）                                    | Gecko の `contenteditable` / ProseMirror / Yjs / MathML Core ネイティブ描画・Slash Menu・IME・選択・表・添付プレビュー・復旧キー再起動・Viewer・危険 URL/外部メディア遮断                                                                                                                                                                             | `e2e-firefox`（`editor-cross-browser.spec.ts`）                                                                          |
| 実機 iOS / Android（任意確認・完了条件外）                       | Playwright シミュレーションで再現できない OS・ハードウェア・PWA ライフサイクル挙動。**自動検証（Chromium / WebKit / Firefox）の通過をもって完了・本番反映可とし、実機確認はオーナーの任意とする**（シミュレーション結果を実機確認済みとは記載しない）                                                                                                 | iPhone Safari / ホーム画面追加 standalone PWA、Android Chrome / インストール済み standalone PWA、iPad + 外付けキーボード |

- **シミュレーションと実機の主な差**:
  - ソフトキーボードと `visualViewport`: OS 予測変換バー・キーボード開閉アニメーション中の `visualViewport` 通知タイミング、`interactive-widget=resizes-content` の iOS WebKit / Android Chrome 間の挙動差。
  - Safe Area: 物理ノッチ・Dynamic Island・ホームインジケータ・ジェスチャーバー・横向き回転時の実 `env(safe-area-inset-*)`（Playwright では CSS カスタムプロパティ注入による疑似検証）。
  - 日本語 IME・タッチ選択: フリック/ローマ字入力、変換候補バーとツールバーの重なり、OS ネイティブの選択ルーペ・コピー/ペーストコールアウトとエディタ書式ツールバーの競合、長押し・ピンチ拡大。
  - standalone PWA・OS ライフサイクル: バックグラウンド中断・OS メモリ回収からの復帰、機内モードでのコールド起動・編集・再接続同期、SW 更新時の未保存編集保全、外部リンクの別ブラウザ遷移、OS カメラ・写真ピッカー・実 HEIC 撮影ファイル、実機 Passkey / Face ID / Touch ID / PRF。
- `bun run test:ui:a11y` はライト・ダークの初期画面、ロック解除・アカウント切替・ログアウト、復旧キーの入力エラー、編集、ページ内検索バー、クイックオープン、変更履歴、競合比較、ゴミ箱・削除確認、端末管理・承認・QRペアリング・失効・鍵更新、ワークスペース共有・招待・ロール変更、設定、モーダル上のエラー通知、オフライン、404 を axe-core の WCAG 2.0/2.1/2.2 A・AA タグで検査します。違反は失敗とし、一律のルール無効化は行いません。添付 JSON の incomplete は必要に応じて確認します。
- 手動検証（任意確認・完了条件外）: NVDA/VoiceOver の読み上げ順とライブ通知、全操作のキーボード到達性・フォーカス可視性、200% 拡大と文字サイズ変更、タッチ操作・実機ソフトキーボード、色だけに頼らない状態表現、実機 Passkey のシステム UI。完了・公開の必須条件とはしない一方、axe 成功だけで WCAG 適合を宣言しません。
- `bun run test:visual` は本番プレビューの初期画面・編集画面・ロック済みエディタ・クイックオープン・設定（セキュリティと復旧）・変更履歴・競合比較・ゴミ箱・オフライン状態・ロック解除・復旧キー入力エラー・404 画面を PC (1280×900) / モバイル (390×844) × ライト / ダークで比較します。Chromium は lockfile の Playwright に合わせ、DPR 1、ja-JP、Asia/Tokyo、固定日時、reduce motion、カーソル非表示、架空のローカル保管庫を使用します。外部アカウントや本番データを使用せず、復旧キーの画面を撮影しません。編集画面はタイトルの反映・保存済みステータス・操作可能な状態を確認してから撮影します。
- 視覚比較はローカルの Linux（既存基準は Ubuntu 24.04 / x64）で実行します。セットアップは lockfile に従う Bun・Playwright Chromium と fontconfig を使用します。Ubuntu では `sudo apt install fontconfig fonts-noto-cjk fonts-noto-color-emoji fonts-liberation fonts-dejavu-core` で基本フォントを導入し、基準環境と同じフォントを揃えます。`environment.json` は OS・アーキテクチャ・Chromium・使用するフォント系統の照合結果を記録します。
- 比較は `bun run test:visual`、同一環境での意図した UI 変更は `bun run test:visual:update`、初回または意図した環境変更は `bun run test:visual:rebaseline` を使います。再生成は一時ディレクトリに全基準画像と manifest を作成し、全テスト成功後にまとめて置き換えます。画像と manifest を同じ PR でレビューし、許容差は変更しません。
- PR の標準 CI は変更に対応する静的チェックと、Vitest の対象変更時に全 Vitest を実行します。UI を変更した PR では関連 E2E、axe、視覚比較を個別に実行し、PWA・全 E2E・視覚比較はリリース前にも実行します。ロードされた資産の計測と記録は `design-baseline.spec.ts`、視覚比較は `ui-visual.spec.ts` が担当します。

## 結果を記録する際の必須情報

- 対象の Git commit SHA / アプリ `version` / 実行日 / OS・Bun・Chromium のバージョン
- 実行コマンド・設定（件数、DB、認証器、環境変数）・成功/失敗/skip 件数・終了コード
- 実行環境の区別（Cloudflare 本番、ローカル workerd、モック、仮想認証器、実機 Passkey）
- 失敗の再現条件、既存 Issue との対応、新規起票した Issue 番号
- セキュリティとデータ保持の確認結果（失敗時の outbox・暗号文・カーソル・鍵世代を含む。機密情報や復号済み本文はログへ出力しない）

過去の成功件数は現行版の合否を保証しません。実行結果は対応する PR・Issue・commit に記録し、未完了検証は [GitHub Issues](https://github.com/kenshiro41/veylo/issues) を正本とします。

## GitHub Actions CI

PR tests は自動整形、候補 merge SHA の準備と差分判定、独立した検証 Job、集約ゲートで構成します。全 Job は同一候補を checkout します。自動整形による push が発生した旧候補は検証対象外とし、新候補で再実行します。フォークには書き込み権限や secrets を渡しません。

差分判定で選択された Vitest と Coverage は1回の実行へ統合し、既存閾値を維持します。E2E、A11y、Storybook、Preview（Visual/PWA/production/dry-run はビルド共有）、Mutation、Performance、Code analysis は独立して実行します。機能 E2E は既定で 4 シャード・各 2 workers とし、`NATIVE_CI_E2E_SHARDS`（1/2/4）と `NATIVE_CI_E2E_WORKERS`（2/4）で調整できます。editor-style は E2E の追加 matrix ジョブとして集約ゲートに含めます。Mutation は既定で 4 シャードとし、`NATIVE_CI_MUTATION_SHARDS`（1/2/4）で調整できます。 CI では計装済み事前検証と変異実行のワーカー総数を 2 に制限し、workerd の初期化とブラウザ実行に必要な計算資源を確保します。テストのタイムアウトと合否基準は変更しません。通常 PR は各シャードの重要変異が存在するファイルに `--include` で計測対象を限定し、同じ PR・シャード・実行環境と品質設定の `.mutator/scopes` を再利用します。依存関係・ソース・テストの変更による無効化は Mutator の snapshot 検証に委ね、全重要変異の厳格ゲートは維持します。成功したゲートの snapshot のみを保存し、過去のレポートはキャッシュしません。リリース候補では対象限定と CI キャッシュを使わず `--full-dry-run` で全テストの事前検証を行います。ローカル・定期検証は既存の対象範囲を維持します。通常 PR の Performance は独立したランナーで 1 サンプルずつ 3 回実行し、全 matrix ジョブの成功を要求します。各ログの計測値はランナーごとの独立した結果として扱い、統合したパーセンタイルは算出しません。リリース候補・ローカル・定期検証では従来どおり同じランナーで 3 サンプルを実行します。PR CI の Performance は headless shell と OS 依存のみを導入します。Visual は Ubuntu 24.04 x64 と既存のフォントを使用し、snapshot の自動更新は行いません。

release-candidate ラベルがある場合は同じ DAG で全検証を選択します。明示的なリリース候補の証跡は live label・対象 SHA・最新 attempt の全検証成功を要求します。通常 PR の成功はこの証跡に代用できません。通常の main 更新からの Workers Builds 自動公開は従来どおりです。週次は dependency-audit.yml で依存監査、静的検証、コード分析、重要変異、性能を検査します。

PR tests の native-required は公開リポジトリと全選択 Job の実成功を要求します。通常 PR の部分再実行では同じ workflow run の同一候補 SHA に対する成功済み Job を再利用できます。release-candidate は全 Job を同一 attempt で実行する必要があります。失敗・取消・欠落・不正な skip は失敗とし、正当な差分 skip のみ許可します。管理者はこの実チェックを ruleset に登録して強制する必要があります。移行とロールバック手順は [CI_MIGRATION.md](CI_MIGRATION.md) を参照してください。公開 CI の logs / artifacts に機密・raw traces・storage state を含めないようにします。
