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

Knip 6.47.0 の [Bun プラグイン](https://github.com/webpro-nl/knip/blob/knip%406.47.0/packages/knip/src/plugins/bun/index.ts) は root の `bun test` スクリプトも各 workspace で解析し、`--preload` の相対パスを workspace に帰属させます。実行時は root の `scripts/bun-compat.ts` が正しいため、root 以外の workspace でこの specifier だけを `ignoreUnresolved` とし、root の解決・他の未解決 import・export 検出は維持します。Knip 更新時は例外を外して再監査し、誤検出が解消されたら削除します。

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
bun run test --project node
bun run test --project browser
bun run test apps/web/src/application/pages/page-crdt.test.ts
bun run test packages/sync
bun run test:e2e tests/e2e/veylo-security.spec.ts
```

対象指定で実行件数が 0 件の場合は成功扱いとせず、対象パスとランナー設定を確認します。ファイル指定は依存先の全テストを自動選択する仕組みではありません。CI の全 Browser Mode テストと既存の品質基準を維持します。

## 全体検証・リリース

リリース前や広範囲の変更では `bun run check:release` を実行します。実行できなかった項目がある場合は項目と理由を明記します。E2E / PWA 実行前には起動中の dev / preview サーバーを終了してください。

通常の E2E は dev サーバーで実行し、本番プレビュー専用の PWA・視覚比較・アセット検証は `test:release:preview` で同じビルドを用いて実行します。一括検証の最後の deploy dry-run もそのビルドを使用します。単独で実行する `test:pwa`、`test:visual`、`deploy:check` は引き続きそれぞれビルドを行います。

リリース前は `bun run test:mutation:targets`（または範囲指定の `bun run test:mutation`）も実行します。`bun run test:mutation:check` は [mutator.config.ts](../mutator.config.ts) に対する重要変異 104 件と [mutator.accepted.json](../mutator.accepted.json) の一致検査、`bun run test:mutation:runner` は一致検査・不正対象の拒否検査・合否判定契約の単体検査であり、いずれも変異の検出能力そのものを検証するものではありません。`bun run test:mutation:targets` は `Killed` または根拠を登録した等価判定（`mutator.accepted.json`）のみを合格とし、`Timeout`・`RuntimeError`・`CompileError`・`NoCoverage`・未実行・欠落・古いレポートによる偽の成功を拒否します。

## テストの役割とツール選定

| 種別 / コマンド                 | 対象と役割                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run test` (`node`)         | 純粋関数、スキーマ、API / Server ルート、直接 Miniflare D1 を使う DB テスト（[vite.config.ts](../vite.config.ts) の Vitest Projects 構成）                                                                                                                                                                                                                                                                                                                                                                                      |
| `bun run test` (`browser`)      | 実 Chromium（Vitest Browser Mode）による Web Crypto、IndexedDB、Web Locks、Yjs / BlockNote、UI、実ブラウザ `fetch` の検証                                                                                                                                                                                                                                                                                                                                                                                                       |
| `bun run test:coverage`         | 未読み込みの実装も含めてカバレッジを計測し、`coverage/index.html` と JSON を生成                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `bun run test:cloudflare`       | 実 workerd / D1 / SQLite Durable Objects / R2 / WebSocket における永続化・冪等再送・Hibernation 復帰・端末失効の検証                                                                                                                                                                                                                                                                                                                                                                                                            |
| `bun run test:deploy`           | デプロイスクリプトと設定生成の検証                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `bun run test:e2e`              | 仮想 WebAuthn 認証器・D1・R2・実 UI を用いた操作・端末間フローの検証                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `bun run test:pwa`              | 本番プレビューにおける CSP・API ルーティング・オフライン再読み込みの検証                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `bun run test:mutation:targets` | `@mizchi/mutator`（設定: [mutator.config.ts](../mutator.config.ts)、カスタム変異: [scripts/mutator/plugin.ts](../scripts/mutator/plugin.ts)、Bun 互換ラッパー: [scripts/mutator/cli.ts](../scripts/mutator/cli.ts)、Browser Mode 用 setup: [scripts/mutator/browser-setup-plugin.ts](../scripts/mutator/browser-setup-plugin.ts)、等価判定: [mutator.accepted.json](../mutator.accepted.json)、厳格ゲート: [scripts/mutator/gate.ts](../scripts/mutator/gate.ts)）で重要変異 104 件を `--only` 検証し、`.mutator/report` へ出力 |

- Bun 1.4.5 の `node:module` に `findPackageJSON` が未実装のため、`scripts/mutator/cli.ts` で `@mizchi/mutator-vitest` の `runtime` を最小限に補完しています。Browser Mode との互換性を保つため、`scripts/mutator/browser-setup-plugin.ts` で `@mizchi/mutator-vitest` の Node 依存 setup を置き換えています。等価変異の登録は公式 CLI（`bun run test:mutation accept <key> --reason ...`）を使用します。
- `fast-check` の失敗は出力される `seed` と `path` で再現できます。CRDT の破損・切断・サイズ超過・欠落履歴・配信順序・同期回復は決定的テストでも確認します。暗号文・復号後のサイズ上限は現行の仕様・実装を参照し、生成テストは小さな有効ブロックに限定します。専用ファジング環境の評価は [#19](https://github.com/kenshiro41/veylo/issues/19) を参照してください。
- ツール選定の詳細、固定 seed の反例・互換性調査、当時の監査結果は [過去の検証記録（固定コミット）](https://github.com/kenshiro41/veylo/blob/347cfababcde149d7c6727810a5cdfbd4bf28ef9/docs/VERIFICATION.md) に保存されています。

## 継続的な品質管理

- **日常・コミット前**: 必要なテストと `bun run check:static` を実行します。整形は `bun run format` でコミット前に適用します。`check:static` と PR CI は静的チェックの失敗後も独立した検査を続け、いずれかが失敗した場合はテストを実行しません。PR CI は文書・開発環境の説明用設定・定期コード分析の設定のみの変更でも整形を検査し、変更パスに応じて静的検査と各テスト群を選択します。未使用・重複検査は週次・手動・リリース前に行います。共有実装・設定・SQL・テスト補助・分類できないコード変更では Vitest、変異対象の事前検査、実 workerd、セキュリティ検査をまとめて実行します。独立したデプロイや性能レポートの補助コードは関連検査を選択します。Playwright 専用の spec・fixture・視覚比較基準、Storybook、Playwright 設定、視覚比較・アセット計測スクリプト、Drizzle の移行メタデータのみの変更では静的検査を行い、runtime・デプロイ検査を省略します。共有テスト補助や Vitest 対象はこの除外に含めません。本番公開を伴わないテスト・補助コードの変更でも、対応する検査を PR で実行します。比較できない場合は検査を省略しません。Workflow・ローカル Action・CI 補助スクリプト・actionlint 設定の変更時は変更判定の回帰テストと actionlint、manifest・lockfile または Bun の依存設定の変更時は脆弱性監査も行います。manifest と lockfile の整合性は frozen install で検証します。Git フックのインストールを前提としません。
- GitHub-hosted runner は Ubuntu 24.04/x64 の OS ラベルを明示し、外部 Action は公式リリースの完全な commit SHA とバージョンのコメントで固定します。Node.js を使用する Cloudflare Builds 設定検証・Storybook・jscpd は `.node-version` の LTS パッチ版を正本とします。Storybook の Playwright は Node の Storybook サーバーを起動するため同じ Node を使用します。jscpd v5 の検出器は Rust バイナリですが npm ランチャーは Node の libc 判定 API を使用するため、Bun 互換を確認するまでは Node で実行します。ローカルでも対象コマンドは Node の版を検証します。`.node-version` 単独変更は専用 workflow、通常の整形検査、外部の Storybook と code_analysis のみを選択し、Bun ベースの runtime・deploy やその他の外部 suite は選択しません。共有コードとの同時変更や比較不能時・再実行では通常の保守的な判定を維持します。開発・アプリ検証のランタイムは `package.json` の `packageManager` に従う Bun です。外部 CI の Bun 版は jq で読み取り、Node に依存しません。外部 runner は Storybook または code_analysis の選択時だけ、イメージ内の Node が正本と一致すれば再利用し、不一致なら公式 Linux 配布物を SHA-256 照合してジョブ内で使用します。GitHub の定期 code-analysis は setup-node を使います。Action 内部の Node 24 はこれと独立した契約です。管理型 runner のビルド番号やプリインストール済みツールはプロバイダが更新するため固定できません。CircleCI の Visual 用 x64 は `ubuntu-2404:2026.11.1`、比較用 Docker は `cimg/node:26.13.1` を使用します。イメージのプリインストール Node と `.node-version` が異なっても、Node を実行する suite だけ正本の版を使用します。Gen2 と Semaphore の管理型イメージは提供されるタグを使用し、Visual の基準画像を更新せずに差分を検証します。
- GitHub Actions の定義・ローカル Action・actionlint 設定・検証スクリプトを変更する場合は、PR 作成前に Linux x64/ARM64 のリポジトリルートで下記のローカル検証を実行します。PR Tests とは独立した [Workflow validation](../.github/workflows/workflow-validation.yml) も合成 merge commit の全 workflow を検証します。PR Tests の定義不正で job が生成されない場合も独立して検証でき、PR Tests 内の既存検証も維持します。両者とも同じスクリプトで公式リリースの固定バージョン・アーキテクチャ別 SHA-256 を照合し、`.github/actionlint.yaml` の限定例外を適用します。ローカルでは `RUNNER_OS=Linux RUNNER_ARCH=X64 bash .github/ci/actionlint.sh`（ARM64 は `ARM64`）で同じ検証を実行できます（公式リリースを取得できるネットワーク接続が必要です）。Browser Mode は headless Chromium を使用するため、PR CI では専用のブラウザ格納先に headless shell と OS 依存を導入します。ローカルの E2E・視覚比較のセットアップは変更しません。
- **未使用・重複検査**: `bun run check:unused`（Knip、設定: [knip.json](../knip.json)）、`bun run check:duplicates`（jscpd、設定: [.jscpd.json](../.jscpd.json)）、`bun run check:duplicates:tests`（設定: [.jscpd-tests.json](../.jscpd-tests.json)）をルートの開発依存として管理し、週次・手動実行およびリリース前に検査します。
  - TanStack の生成ルート・Worker エントリ・動的ロード・テスト/設定ファイル由来の検出結果は実際の参照関係と照合します。公開契約・暗号処理・独立したテストの意図的な重複を考慮し、機械的な削除・共通化は避けます。
  - 初回検出結果を確認するまで PR・自動デプロイの必須条件には含めず、重複率の上限も初回計測を確認してから設定します。
- **定期監査**: [dependency-audit.yml](../.github/workflows/dependency-audit.yml) により、`main` の依存設定変更時・週次・手動実行で脆弱性を検査します。`main` の週次・手動実行では静的チェック（整形検査を含む）を行います。定期検査は読み取り専用とし、検出された問題は通常の PR で修正します。
- **PR の自動修正**: `main` 宛ての同一リポジトリ内の PR では、検証に先立ち固定された PR head の SHA に対して、静的チェックの対象変更がある場合は安全な lint 修正を適用し、その後に整形します。比較不能時や再実行時は lint 修正も実施します。変更パス判定・自動修正・push の制御スクリプトは workflow と同じ固定 SHA から作業ツリー外に取り出し、PR head の内容に依存せず実行します。必須検査は別の読み取り専用 job で合成 merge commit に対して実施し、依存パッケージのダウンロードキャッシュのみを共有します。lint の提案修正・危険な修正は対象外とし、自動修正できない違反は最終リビジョンの読み取り専用検査で判定します。追跡済みファイルに差分があれば head ブランチにのみコミット・push し、旧リビジョンの必須検査は成功させず、新しい PR CI で検証します。自動修正に差分がなければ同じ PR CI で検証を続けます。`main` への直接 push は行いません。lockfile の変更は自動修正コミットに含めず、検出時は失敗とします。fork・Dependabot・`main` 以外を base とする PR は検査のみとし、自動修正コミットは固定 SHA の直接の子に限定し、明示的な SHA lease でリモートの一致を原子的に検証します。ブランチの削除・巻き戻し・並行更新や保護による拒否時は失敗とし、強制上書きは行いません。完全自動で新しい PR CI を起動するには、対象リポジトリだけに Contents: write を許可した GitHub App を設定し、Actions の変数 `FORMAT_APP_CLIENT_ID` とシークレット `FORMAT_APP_PRIVATE_KEY` を登録します。未設定時は `GITHUB_TOKEN` を使用し、新しい PR CI の承認が必要です。Workflow ファイルへの書き込みが権限で拒否された場合は手動で修正します。
- **リリース候補**: README の Workers Builds 構成では `main` 更新後に自動公開されるため、公開前にリリース候補で `bun run check:release` と重要変異テストを完了させます。これらのローカル検証は自動デプロイの機械的なゲートではありません。検証後に候補の内容が変わった場合は改めて検証します。変異テストは独立した作業環境で別途実行し、性能関連の変更は [performance-verify Skill](../.agents/skills/performance-verify/SKILL.md) に従って同条件で変更前後を比較します。PR CI では E2E・全カバレッジ・重要変異テストを常時実行せず、変更に対応する検査を選択します。

## テスト設計と障害注入

- Web、crypto、storage、sync、tests 配下の実ブラウザ固有 API に依存しないテストは `*.node.test.ts` とし、Node project で実行します。Web の application / ui、crypto、storage、sync、tests のその他の `*.test.ts` は Browser Mode で実行します。API client の fetch stub と通信制御・wire schema のテストは Node project で実行し、実ブラウザでの通信は統合テストと E2E で検証します。Node 対象は Browser Mode から除外し、実ブラウザ固有の保証をモックによって置換しません。

`bun run ci` は API の実署名・認可の永続化境界を検証する `test:security-audit` と、性能レポートの集計・失敗時出力を検証する `test:performance:report` も実行します。

- 純粋な変換と境界条件は対象モジュールの隣で検証します。暗号は実 Web Crypto と独立した固定ベクトル、同期は実 IndexedDB と制御された通信を使います。API ルートテストで外部境界を置き換える場合も、永続化や認可の契約は workerd の統合テストで確認します。
- 復旧テストでは失敗の発生箇所を制御し、例外だけでなく保存済みデータ・履歴・outbox・カーソル・他利用者への副作用・再試行後の状態を確認します。
- 生成テストでは実行回数と `seed` を明示し、暗号学的乱数自体の検証を除いて再現可能な入力を使用します。
- E2E は実ブラウザでしか確認できない操作・端末間の動作に集中し、下位層で同じ条件を検証できる場合は下位層を優先します。失敗の隠蔽ではなく原因の解消を優先し、重い検証は変更範囲とリリース条件で選択します。

## UI 回帰とアクセシビリティ

- Playwright は責務別ディレクトリと project で選択します。開発サーバーは `playwright.config.ts` の `e2e`（`tests/e2e/`）と `accessibility`（`tests/accessibility/`）、本番 Preview は `playwright.preview.config.ts` の `pwa`（`tests/pwa/`）、`visual`（`tests/visual/`）、`production`（`tests/production/`）を使います。専用 fixture・snapshot は同じディレクトリに置き、複数 suite で使用する browser fixture は `tests/fixtures/browser/` に置きます。`bun run test:e2e` / `bun run test:ui:a11y` / `bun run test:pwa` / `bun run test:visual` / `bun run test:production` を個別に実行できます。Preview のビルド済み成果物を再利用する場合は `bun run test:preview --project=<name>`、全 Preview suite は `bun run test:release:preview` で実行します。suite の選択は config/project で行い、環境変数による spec の skip は不要です。Visual の既存基準画像と環境 manifest は維持します。PR CI の対象変更時は全 project の `--list` でテスト探索を確認します。

- Browser Mode の `ui.fixture.ts` と Playwright の `tests/fixtures/browser/veylo.fixture.ts` を各ランナーの保管庫作成・後始末の正本とします。設定のタブ操作、入力エラー、削除・復元等は既存 Browser Mode、レスポンシブ・オフライン・エディタの操作は既存 E2E と `editor-style` を利用します。設定ダイアログのフォーカス循環と axe の画面監査は実ブラウザテストで検証します。エディタのサンプルデータは `editor-style.fixture.ts` を維持し、本番プレビューで内部モジュールをロードしません。
- `bun run test:ui:a11y` はライト・ダークの初期画面、復旧キーの入力エラー、編集、設定、オフラインを axe-core の WCAG 2.0/2.1/2.2 A・AA タグで検査します。違反は失敗とし、一律のルール無効化は行いません。添付 JSON の incomplete は手動で確認します。
- 手動検証: NVDA/VoiceOver の読み上げ順とライブ通知、全操作のキーボード到達性・フォーカス可視性、200% 拡大と文字サイズ変更、タッチ操作・実機ソフトキーボード、色だけに頼らない状態表現、実機 Passkey のシステム UI。axe 成功だけで WCAG 適合を宣言しません。
- `bun run test:visual` は本番プレビューの初期画面・編集画面を PC (1280×900) / モバイル (390×844) × ライト / ダークで比較します。Chromium は lockfile の Playwright に合わせ、DPR 1、ja-JP、Asia/Tokyo、固定日時、reduce motion、カーソル非表示、架空のローカル保管庫を使用します。外部アカウントや本番データを使用せず、復旧キーの画面を撮影しません。編集画面はタイトルの反映・保存済みステータス・操作可能な状態を確認してから撮影します。
- 視覚比較はローカルの Linux（既存基準は Ubuntu 24.04 / x64）で実行します。セットアップは lockfile に従う Bun・Playwright Chromium と fontconfig を使用します。Ubuntu では `sudo apt install fontconfig fonts-noto-cjk fonts-noto-color-emoji fonts-liberation fonts-dejavu-core` で基本フォントを導入し、基準環境と同じフォントを揃えます。`environment.json` は OS・アーキテクチャ・Chromium・使用するフォント系統の照合結果を記録します。
- 比較は `bun run test:visual`、同一環境での意図した UI 変更は `bun run test:visual:update`、初回または意図した環境変更は `bun run test:visual:rebaseline` を使います。再生成は一時ディレクトリに全 8 画像と manifest を作成し、全テスト成功後にまとめて置き換えます。画像と manifest を同じ PR でレビューし、許容差は変更しません。
- PR の標準 CI は変更に対応する静的チェックと、Vitest の対象変更時に全 Vitest を実行します。UI を変更した PR では関連 E2E、axe、視覚比較を個別に実行し、PWA・全 E2E・視覚比較はリリース前にも実行します。ロードされた資産の計測と記録は `design-baseline.spec.ts`、視覚比較は `ui-visual.spec.ts` が担当します。

## 結果を記録する際の必須情報

- 対象の Git commit SHA / アプリ `version` / 実行日 / OS・Bun・Chromium のバージョン
- 実行コマンド・設定（件数、DB、認証器、環境変数）・成功/失敗/skip 件数・終了コード
- 実行環境の区別（Cloudflare 本番、ローカル workerd、モック、仮想認証器、実機 Passkey）
- 失敗の再現条件、既存 Issue との対応、新規起票した Issue 番号
- セキュリティとデータ保持の確認結果（失敗時の outbox・暗号文・カーソル・鍵世代を含む。機密情報や復号済み本文はログへ出力しない）

過去の成功件数は現行版の合否を保証しません。実行結果は対応する PR・Issue・commit に記録し、未完了検証は [GitHub Issues](https://github.com/kenshiro41/veylo/issues) を正本とします。

## 外部 CI

`#202` の外部 CI は `.github/ci/check-paths.sh` で一元判定し、通常 PR では PR tests の成功後に必要な provider のみ非同期起動します。GitHub Actions は従来の自動修正・静的検査・全 Vitest・workerd・セキュリティ監査を維持します。Playwright の suite は責務別ディレクトリと project によって選択し、開発サーバー用と本番 Preview 用をそれぞれ一度起動します。CI 設定変更時は既存のパス判定検査 step で外部 CI の runner/controller の回帰テストと YAML 構文検査も実行します。controller は `.github/ci/external-ci-control.ts`、provider API と境界検証は `.github/ci/external-ci-api.ts` に集約します。Node.js 22 以上のネイティブ型消去と `node:test` を使い、信頼済み controller に npm/Bun 依存のインストールや候補コードの実行を追加しません。ローカルの契約検証は `node --experimental-strip-types --test .github/ci/external-ci-control.test.ts .github/ci/external-ci-control.cli.test.ts` で実行します。GitHub actionlint は GitHub Actions 専用です。CircleCI は公式 CLI の `circleci config validate .circleci/config.yml --next` で確認し、Semaphore は起動前に公式 `/api/v1alpha/yaml` で検証します（アカウント接続後）。CircleCI は E2E・A11y・Visual・Storybook・PWA・preview・dry-run、Semaphore は Coverage・重要変異・性能・未使用/重複検査を担当します。Storybook は選択時のみ独立した workflow で実行します。Visual は Ubuntu 24.04/x64 の `vm-x64` に固定し、非 Visual と Storybook は candidate-v1 の固定契約として `vm-arm-gen2` を使用します。実行環境の変更は契約を更新して新しい必須 status へ移行します。x64 small は machine executor には存在しないため Docker executor で比較します。Gen2 は公式対応タグ `ubuntu-2404:current` を使用します。ARM Gen2 は beta であり互換性・費用対効果は未確認です。Visual を含む browser workflow は従来の固定タグの x64 で実行し、ARM への移行は別環境で基準画像・フォント・再現性を確立してから判断します。Semaphore は Ubuntu 24.04 ARM の `r1-standard-2`（2 vCPU / 4 GB）を既定とし、メモリ不足や費用対効果の実測に応じて `r1-standard-4`（4 vCPU / 8 GB）を検討します。性能測定の比較は同一アーキテクチャ・同一マシン構成で新しい基準を取得してから行います。既存の Coverage 閾値は変更せず、全 Vitest との重複は実測で統合可能と判断するまで維持します。

### 設定

1. [CircleCI](https://circleci.com/pricing/) と [Semaphore](https://semaphore.io/pricing) で Private repository の無料枠、カード不要、machine credits、同時実行、超過時の停止を確認し、課金を許可しない検証用プロジェクトを作成します。CircleCI は GitHub OAuth 連携（`gh/owner/repo` の v2 API）、Semaphore は GitHub 連携を使用します。
2. 両社で自動 push/PR トリガーを無効化し、GitHub への status 通知を有効にします。Semaphore CLI の `sem edit project <project-name>` で `spec.repository.status.pipeline_files` に `.semaphore/external-pr.yml` と `.semaphore/external-release.yml` の両方を `level: pipeline` で登録します（[公式設定](https://docs.semaphore.io/reference/project-yaml#status)）。週次は PR ではなく対象 main commit SHA に終端 status を通知し、External CI controller の status/check_run 経路で同一 SHA の `veylo/weekly-semaphore` が更新されることを実アカウントで確認します。provider 側のプロジェクト・context・組織 secrets には本番・status 書込・API 起動トークンを登録しません。checkout の権限を読み取りに限定します。
3. GitHub Environment `external-ci-pilot` の deployment branch を `main` のみに限定し、environment secrets `EXTERNAL_CIRCLE_TOKEN`、`EXTERNAL_SEMAPHORE_TOKEN` を登録します。repository vars に `EXTERNAL_SEMAPHORE_ORG`（サブドメイン）、`EXTERNAL_SEMAPHORE_PROJECT`（UUID）を登録します。外部 project の quota、token 権限、status の発行元を確認した後に `EXTERNAL_CI_PILOT_ENABLED=true` に設定します。
4. 実際のテスト PR で SHA・親・provider の pipeline/job ID・status の対応を確認します。正常、正当な skip、失敗、取消、API 失敗、同時 push、再実行、無料枠枯渇を確認した後に、GitHub ruleset で `veylo/candidate-v1-external-native`、`veylo/candidate-v1-external-circleci` と `veylo/candidate-v1-external-semaphore` を GitHub Actions 発行元の必須 status として設定し、既存 PR tests を維持します。Require branches to be up to date を有効にし、古い head の成功を採用しません。merge queue は別途検証するまで有効にしません。

### 実行・障害復旧

- controller は main の固定 checkout から実行し、候補のファイルは checkout せず Git object と親 SHA を確認します。外部 CI は固定 SHA と親を検証し、受領した明示的な検証項目だけを実行します。GitHub Runner は provider の完了待ちを行いません。
- 外部検証の識別子は合成 merge SHA（head/base は親で照合）、PR/release プロファイルと versioned context `candidate-v1` です。固定候補の lockfile・provider 設定・パス選択と信頼済み executor 方針を用います。GitHub の run/attempt は起動資格（現行 GitHub 検証成功）の確認にだけ用い、外部の結果を無効化しません。Actions API の head SHA は合成 merge SHA と異なるため、workflow の `run-name` に `github.sha` を含め、現行 PR の親 SHA と API の `display_title` を合わせて確認します。旧 run は新契約の起動資格にしません。外部パス選択は attempt に依存しません。共通候補の同一性は PR の open 状態・番号・head/base/merge SHA・信頼区分で判定し、release-candidate ラベルは release profile の起動資格としてのみ扱います。ラベル付与・除去は通常 PR の起動・結果・期限に影響しません。release の実行 POST 直前にラベルを照合し、除去済みなら未送信の起動を元の期限内で延期します。既に起動した検証は同一候補の証跡として照合し、ラベル除去だけで provider の成功を破棄しません。再付与後も期限・最新 native 実成功を要求し、公開用の照合では開始時と最終確認時にラベル必須とします。GitHub のネイティブ必須 job と外部の必須 status は独立させます。条件を変える信頼済み設定・外部環境の変更では、新 SHA または新契約の必須 context を使用し、同一条件と確認できない成功を引き継ぎません。
- provider 通知自体の成否は採用せず、controller が記録した ID、SHA、project、workflow/pipeline/job を API で照合します。候補が変われば結果を採用しません。失敗・取消・未確認は成功にせず、明示的な対象外のみ success とします。GitHub の実成功は独立した `veylo/candidate-v1-external-native` / `veylo/candidate-v1-release-native` commit status で判定します。現行 run/attempt の開始時に pending、完了時は workflow と実必須 job の success のみ success（skip・neutral・取消・欠落は failure）とします。外部成功は無効化しません。PR の unit-tests は `!cancelled()` 条件で、取消時は実行を継続せず、formatter の期待結果と最終 job の成功を明示検査します。native job 自体も必須のままにし、controller の非同期通知だけにマージ保証を依存させません。
- provider ごとの status を起動記録とし、成功 run の通知後に未起動のみ選択します。起動期限は初回成功通知の run 更新時刻から2時間とし、pending に絶対時刻を保存します。選択前・準備後・起動意図の保存後に候補と期限を再確認し、実行 POST 直前の最後の同期処理で期限を照合します。Semaphore の YAML 検証は非冪等な実行 POST と分離し、起動意図を保存する前に完了させます。期限超過・候補変更を検出した場合は実行 POST を行わず failure とします。準備失敗、意図保存の応答喪失、意図保存後の一時的な照合失敗・native rerun は、その invocation が実行 POST を呼び出していなければ未送信と判別できるため、元の絶対期限の Awaiting dispatch を維持または復元します。実行 POST の応答喪失・ID 保存失敗・未送信状態の復元失敗・Dispatching を残したままの controller 中断では自動再送せず安全停止します。外部 API と GitHub の状態は原子的に変更できないため、最終照合から実行 POST 到達までの候補変更は provider の固定 SHA/親照合と lifecycle 取消で扱います。片方の失敗でももう片方を処理します。通知が欠落した場合は controller の workflow_dispatch に PR 番号を指定し再照会します。明示的な外部再試行は該当 provider の過去実行が終了または停止済みであることを確認し、`retry_external=external-circleci:MERGE_SHA:STATUS_ID`（または external-semaphore / release-circleci / release-semaphore）を指定します。現在の終端 status ID と一致する場合だけ pending に戻し、最新 GitHub 検証が成功してから起動します。重複操作で新しい ID を無効化しません。古い候補は lifecycle relay で取消を試み、週次の契約は維持します。既存の任意の日次再照会以外の待機・polling は追加しません。
- 非同期の status だけでは、同じ SHA の rerun 要求から開始通知までの競合を原子的に閉じられません。GitHub は skipped/neutral を必須 check の成功相当とするため、実アカウントで native job と native status の組合せを検証し、開始直後・取消直後・部分 rerun・release ラベル操作・controller 未起動/取消時もブロックされることを確認する必要があります。既存 controller の開始通知を native status の更新に利用し、外部 POST は増やしません。新しい待機 job はありません。partial rerun で対象必須 job の同一 attempt の証跡が欠落する場合は成功にせず、全 job の再実行を要求します。
- 週次 Semaphore は重要変異・性能・Knip/jscpd を実行し、`veylo/weekly-semaphore` に対象 SHA と workflow/pipeline ID、終端結果を記録します。日曜20:43 UTC の週次起動に対し、既存の日次再照会を23:13 UTCに配置します。週次の結果は記録済み workflow/pipeline ID・main SHA・project・pipeline file・job 結果を照合し、Semaphore API の `created_at` / `done_at` によって記録時刻から2時間以内に完了したことを確認します（[公式 API](https://docs.semaphore.io/reference/api#describe-a-pipeline)）。通知が翌日まで欠落しても、期限内の成功は成功として回復します。期限後の完了・完了時刻不明・照合不一致は failure、期限を過ぎても実行中または API 取得不能なら取消を試行して failure にします。一日一度の再照会のみで待機 runner は追加しません。14日より古い SHA は手動 `weekly_sha` で再照会できます。導入時は40分以上の週次実行、終端通知、通知欠落後の手動または日次再照会、期限超過と API 障害を実アカウントで確認します。既存週次の重複検査は provider の実動作と結果通知が確認できた後、別 PR で移管します。本 PR では既存の定期検査を常に維持します。機密情報を含む可能性がある raw traces、screenshots、coverage HTML は外部公開せず、固定 SHA・検証名・経過秒・終了コード・coverage 合計のみを artifact として保存します。

### 現在の強制保護と通知の実証

Private repository の main は現時点で branch protection が無効、required context は未設定です。rulesets API は GitHub Pro または公開リポジトリを要求する 403 を返します。従って外部 status が欠落していても GitHub がマージ可能と表示することがあります。プラン変更や公開設定変更は別途管理者の承認が必要です。未保護の間、通常マージ・自動公開を停止し、管理者が明示的に承認した移行検証に限ります。手動の `verify_only=true` は最新候補の時点照合であり、GitHub による強制マージゲートではありません。

手動 reconcile は PR 番号を正の安全な整数の文字列で指定します（週次 SHA の指定時は PR 欄を空にします）。native の workflow_run は固定名と動的 run-name の両方を受け取れる prefix filter を用い、許可された workflow path/event に限定し、数値の PR ID を正規化してから同じ PR の concurrency group に入れます。通知欠落の根因は未確定です。main 反映後に新候補で開始・完了通知、native 実成功、provider ID または対象外記録、結果と重複起動なしを確認します。通知が欠落した場合は Actions のイベント・workflow path・対象 SHA と status を確認し、手動 reconcile で最新候補を再照会します。#230 は実証と強制保護の確認が完了するまで open を維持します。

### 移行手順（管理者の明示承認が必要）

1. 現在の protection/ruleset・required context・発行元・strict up-to-date・bypass 権限・自動マージと自動公開設定を記録する。Private repository では ruleset API がプラン制限403、branch protection API が integration 権限不足403のため、管理者 UI で確認する。新しい required context を強制できない場合は導入を中止し、プラン変更等を別承認にする。
2. 管理者が通常マージ・main への直接 push・自動マージ・自動公開を停止し、他の書込者を排除した移行ウィンドウを承認する。旧 required context を外さない。旧 provider の残存実行を停止/完了確認し、切替前の main SHA と設定を記録する。管理者の例外操作で controller 導入PRだけを統合する（事前承認がなければ実行しない）。workflow_run は default branch のコードで動くため、この段階が必要。
3. main 上で新 controller が動作することを確認し、テスト用PRの新候補を検証する。native job と新 native/provider contexts を追加の必須チェックとして設定する。旧 context は移行ウィンドウ中に維持する。必要なら旧保護を維持したまま追加チェックの設定可否・発行元を確認する。
4. 同一SHAの正常・failure・cancelled・skipped/neutral・partial rerun・別run、開始通知遅延/欠落・controller取消、head/base更新、偽status、releaseのラベル付与/除去、実providerのID・結果と課金比較を確認する。旧必須チェックが新テストのマージ可否観測を隠す場合は、同等の保護を持つ隔離テストブランチ/リポジトリで実証する。旧保護を緩めて通常マージを再開しない。
5. 手動 controller の `pr` と `verify_only=true` で最新の実 run/job と記録済み status を読み取り照合できる。これは時点確認であり、強制保護や原子的マージを代替しない。実際の強制と取消競合を証明できない場合はマージ停止を継続してロールバックする。公開時の手動照合にはさらに `verify_release=true` を指定し、ラベルがなければ拒否する。release gate はラベル除去や skipped を公開許可にせず、全 release context の強制または独立した公開ゲートが成立するまで自動公開を再開しない。
6. 全確認後、承認の下で新必須チェックを残したまま旧contextを除去し、通常マージを再開する。失敗時はマージ停止中に導入コミットを revert し、旧設定・controller を復元して旧契約で新候補の正常検証を確認してから再開する。旧成功を新 context にコピーしない。#227/#222 は実証完了までオープンのままにする。

### リリース候補

PR に `release-candidate` ラベルを付けると Release candidate checks が全 GitHub 検証を行い、成功後に `veylo/candidate-v1-release-native` / `veylo/candidate-v1-release-circleci` / `veylo/candidate-v1-release-semaphore` で全外部検証を実行します。全結果とローカル `check:release` の契約が同一候補で確認できるまでは公開しません。Cloudflare Builds の自動公開はこの PR だけでは機械的に制御できません（#120）。自動公開を停止するか、全 main 宛て PR に release status を必須にする等の運用・ruleset 設定が必要です。

実際のアカウントでの起動、status 発行元・ruleset の挙動、quota、Visual フォント、cold/warm 時間・credits の実測は導入完了前に記録します。未確認の外部設定を完了扱いにしません。
