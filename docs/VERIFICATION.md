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
- PR CI の actionlint は公式リリースの固定バージョン・アーキテクチャ別 SHA-256 を照合して実行します。Browser Mode は headless Chromium を使用するため、PR CI では専用のブラウザ格納先に headless shell と OS 依存を導入します。ローカルの E2E・視覚比較のセットアップは変更しません。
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

`#202` の外部 CI は `.github/ci/check-paths.sh` で一元判定し、通常 PR では PR tests の成功後に必要な provider のみ非同期起動します。GitHub Actions は従来の自動修正・静的検査・全 Vitest・workerd・セキュリティ監査を維持します。Playwright の suite は責務別ディレクトリと project によって選択し、開発サーバー用と本番 Preview 用をそれぞれ一度起動します。CI 設定変更時は既存のパス判定検査 step で外部 CI の runner/controller の回帰テストと YAML 構文検査も実行します。GitHub actionlint は GitHub Actions 専用です。CircleCI は公式 CLI の `circleci config validate .circleci/config.yml --next` で確認し、Semaphore は起動前に公式 `/api/v1alpha/yaml` で検証します（アカウント接続後）。CircleCI は E2E・A11y・Visual・Storybook・PWA・preview・dry-run、Semaphore は Coverage・重要変異・性能・未使用/重複検査を担当します。Storybook は選択時のみ独立した workflow で実行します。Visual は Ubuntu 24.04/x64 の `vm-x64` に固定し、非 Visual と Storybook は `EXTERNAL_CIRCLE_BROWSER_EXECUTOR` / `EXTERNAL_CIRCLE_STORYBOOK_EXECUTOR` で `vm-arm-gen2`（既定）、`vm-x64`、`vm-x64-gen2`、`docker-x64-small`、`docker-x64-medium` を切り替えます。x64 small は machine executor には存在しないため Docker executor で比較します。Gen2 は公式対応タグ `ubuntu-2404:current` を使用します。ARM Gen2 は beta であり互換性・費用対効果は未確認です。Visual を含む browser workflow は従来の固定タグの x64 で実行し、ARM への移行は別環境で基準画像・フォント・再現性を確立してから判断します。Semaphore は Ubuntu 24.04 ARM の `r1-standard-2`（2 vCPU / 4 GB）を既定とし、メモリ不足や費用対効果の実測に応じて `r1-standard-4`（4 vCPU / 8 GB）を検討します。性能測定の比較は同一アーキテクチャ・同一マシン構成で新しい基準を取得してから行います。既存の Coverage 閾値は変更せず、全 Vitest との重複は実測で統合可能と判断するまで維持します。

### 設定

1. [CircleCI](https://circleci.com/pricing/) と [Semaphore](https://semaphore.io/pricing) で Private repository の無料枠、カード不要、machine credits、同時実行、超過時の停止を確認し、課金を許可しない検証用プロジェクトを作成します。CircleCI は GitHub OAuth 連携（`gh/owner/repo` の v2 API）、Semaphore は GitHub 連携を使用します。
2. 両社で自動 push/PR トリガーを無効化し、GitHub への status 通知を有効にします。Semaphore CLI の `sem edit project <project-name>` で `spec.repository.status.pipeline_files` に `.semaphore/external-pr.yml` と `.semaphore/external-release.yml` の両方を `level: pipeline` で登録します（[公式設定](https://docs.semaphore.io/reference/project-yaml#status)）。週次は PR ではなく対象 main commit SHA に終端 status を通知し、External CI controller の status/check_run 経路で同一 SHA の `veylo/weekly-semaphore` が更新されることを実アカウントで確認します。provider 側のプロジェクト・context・組織 secrets には本番・status 書込・API 起動トークンを登録しません。checkout の権限を読み取りに限定します。
3. GitHub Environment `external-ci-pilot` の deployment branch を `main` のみに限定し、environment secrets `EXTERNAL_CIRCLE_TOKEN`、`EXTERNAL_SEMAPHORE_TOKEN` を登録します。repository vars に `EXTERNAL_SEMAPHORE_ORG`（サブドメイン）、`EXTERNAL_SEMAPHORE_PROJECT`（UUID）を登録します。外部 project の quota、token 権限、status の発行元を確認した後に `EXTERNAL_CI_PILOT_ENABLED=true` に設定します。
4. 実際のテスト PR で SHA・親・provider の pipeline/job ID・status の対応を確認します。正常、正当な skip、失敗、取消、API 失敗、同時 push、再実行、無料枠枯渇を確認した後に、GitHub ruleset で `veylo/external-circleci` と `veylo/external-semaphore` を GitHub Actions 発行元の必須 status として設定し、既存 PR tests を維持します。Require branches to be up to date を有効にし、古い head の成功を採用しません。merge queue は別途検証するまで有効にしません。

### 実行・障害復旧

- controller は main の固定 checkout から実行し、候補のファイルは checkout せず Git object と親 SHA を確認します。外部 CI は固定 SHA と親を検証し、受領した明示的な検証項目だけを実行します。GitHub Runner は provider の完了待ちを行いません。
- provider status/check の通知を契機として、GitHub 側から該当する provider pipeline / workflow / job を API 照会します。通知自身の success は信頼せず、記録済み ID・SHA・project・期待する job の成功を照合します。合格・正当な skip だけが success です。古い結果は現行 merge SHA には反映しません。再実行は PR tests の新しい attempt で行います。controller は開始時に前世代の結果を pending に戻し、run number・attempt・run ID の世代を記録します。unit-tests と release-github は同じ世代の準備完了を確認します。ただし、同一 head/base/PR の初回実行（attempt 1、対象 workflow の run が一つ）で過去の外部 status/dispatch が存在しない場合は、準備が遅延しても GitHub 検証を成功させ、必須 provider status が欠落または pending のまま controller の完了イベントを待ちます。再実行や同一候補の別 run では古い成功が残り得るため、準備未完了なら引き続き fail closed とします。静的な SHA 単位の必須 status を用いる限り、準備なしの直接再実行や同一 SHA の新規 run の制約は残ります。再実行時は信頼済み controller で次の attempt を先に準備する手順を使用できます。失敗・取消の完了イベントでも結果を無効化し、外部結果の採用直前に GitHub API で最新世代を照合します。
- API 失敗は failure または pending のままとし、通知が来ない場合は External CI controller の workflow_dispatch に PR 番号を指定して、PR tests と release candidate の現行 GitHub run を独立して復旧し、最後に両者の provider 結果を再照会します。provider ごとの必須 status を起動記録の正本とし、現行世代の `Awaiting GitHub` のうち記録時点から2時間以内のもののみ起動対象とします。復旧候補の選択時と起動直前に同じ記録の期限を確認します。期限超過時はイベント順序にかかわらず failure とし、新しい attempt の準備を案内します。起動済み provider の2時間期限と週次の完了時刻契約は維持します。起動済み ID・対象外・確定失敗は再起動しません。未起動の provider がなければ候補取得・検証項目選択を省略します。起動要求前に `Dispatching` を永続化し、要求の応答または ID の保存が失われた場合は、同じ世代で自動再送せず `failure` としてブロックします。provider 側で起動の有無を調べ、残存実行を確認・停止してから次の attempt を準備します。片側の失敗によって他方の未起動処理は中断しません。一方の復旧に失敗しても他方を処理し、全体の失敗を報告します。再実行前の準備は同 workflow の `pr` と `prepare_retry=RUN_ID.ATTEMPT`（完了済みの現在の ID と attempt）を指定します。controller は PR・head/base/merge SHA・対象 workflow・run number・attempt・ID・最新性を照合し、旧 provider 結果を pending にしてから次の attempt の準備を記録します。成功を確認してから GitHub の Rerun を実行します。準備完了まで課金ランナーで待たず、候補コードや外部 CI を実行しません。準備済みの次 attempt が開始される前の旧完了通知は新世代を上書きできません。準備が失敗した場合は直接再実行せず、controller のログを確認して同じ準備操作を再試行します。準備後に PR の head/base が変化した場合は新しい候補の通常検証を使用します。なお GitHub UI の直接 rerun を禁止する設定は導入しておらず、無準備の直接再実行時の競合は未解決です。単一 PR が特定できる workflow_run と PR 番号を指定した手動操作は route job を省略し、同一 PR の直列化グループで直接 controller を実行します。PR・リリース候補の2時間を超過した pending は provider API の可否にかかわらず再照会時に取消を試行して failure にします。週次だけは下記の完了時刻契約を適用します。古い run は全 base の PR の更新・close と同じ head の merge SHA 更新・再実行時に可能な範囲で取り消します。ライフサイクル relay は識別子のみを引き渡し、既定ブランチの controller が GitHub API で現行 PR と記録済み候補を再確認します。PR 単位の concurrency queue で controller を直列化します。通知が欠落した場合も未確認結果は成功にせず、手動再照会で現行 run を処理します。GitHub 検証自体が失敗した場合は controller を確認した後に該当 workflow を再実行します。任意の `EXTERNAL_CI_DAILY_RECONCILE=true` で一日一度の未完了候補の再照会を有効化できます（継続 polling は行いません）。無料枠枯渇時は課金せず、必須チェックを安易に解除しません。
- 週次 Semaphore は重要変異・性能・Knip/jscpd を実行し、`veylo/weekly-semaphore` に対象 SHA と workflow/pipeline ID、終端結果を記録します。日曜20:43 UTC の週次起動に対し、既存の日次再照会を23:13 UTCに配置します。週次の結果は記録済み workflow/pipeline ID・main SHA・project・pipeline file・job 結果を照合し、Semaphore API の `created_at` / `done_at` によって記録時刻から2時間以内に完了したことを確認します（[公式 API](https://docs.semaphore.io/reference/api#describe-a-pipeline)）。通知が翌日まで欠落しても、期限内の成功は成功として回復します。期限後の完了・完了時刻不明・照合不一致は failure、期限を過ぎても実行中または API 取得不能なら取消を試行して failure にします。一日一度の再照会のみで待機 runner は追加しません。14日より古い SHA は手動 `weekly_sha` で再照会できます。導入時は40分以上の週次実行、終端通知、通知欠落後の手動または日次再照会、期限超過と API 障害を実アカウントで確認します。既存週次の重複検査は provider の実動作と結果通知が確認できた後、別 PR で移管します。本 PR では既存の定期検査を常に維持します。機密情報を含む可能性がある raw traces、screenshots、coverage HTML は外部公開せず、固定 SHA・検証名・経過秒・終了コード・coverage 合計のみを artifact として保存します。

### リリース候補

PR に `release-candidate` ラベルを付けると Release candidate checks が全 GitHub 検証を行い、成功後に `veylo/release-circleci` / `veylo/release-semaphore` で全外部検証を実行します。全結果とローカル `check:release` の契約が同一候補で確認できるまでは公開しません。Cloudflare Builds の自動公開はこの PR だけでは機械的に制御できません（#120）。自動公開を停止するか、全 main 宛て PR に release status を必須にする等の運用・ruleset 設定が必要です。

実際のアカウントでの起動、status 発行元・ruleset の挙動、quota、Visual フォント、cold/warm 時間・credits の実測は導入完了前に記録します。未確認の外部設定を完了扱いにしません。
