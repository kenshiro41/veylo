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

Bun / Miniflare の開発・検証用互換処理は [scripts/bun-compat.ts](../scripts/bun-compat.ts) に限定し、本番コードには含めません。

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

リリース前や広範囲の変更では次のコマンドを実行します。実行できなかった項目がある場合は項目と理由を明記します。E2E / PWA 実行前には起動中の dev / preview サーバーを終了してください。

```sh
bun run ci
bun run test:coverage
bun run test:e2e
bun run test:pwa
bun run build
bun run deploy:check
bun audit
```

リリース前は `bun run test:mutation:targets`（または範囲指定の `bun run test:mutation`）も実行します。`bun run test:mutation:check` は重要変異 104 件と [mutator.accepted.json](../mutator.accepted.json) の一致検査、`bun run test:mutation:runner` は一致検査と不正対象の拒否検査であり、いずれも変異の検出能力そのものを検証するものではありません。

## テストの役割とツール選定

| 種別 / コマンド                 | 対象と役割                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run test` (`node`)         | 純粋関数、スキーマ、API / Server ルート、直接 Miniflare D1 を使う DB テスト（[vite.config.ts](../vite.config.ts) の Vitest Projects 構成）                                                                                                                                                                                                                                            |
| `bun run test` (`browser`)      | 実 Chromium（Vitest Browser Mode）による Web Crypto、IndexedDB、Web Locks、Yjs / BlockNote、UI、実ブラウザ `fetch` の検証                                                                                                                                                                                                                                                             |
| `bun run test:coverage`         | 未読み込みの実装も含めてカバレッジを計測し、`coverage/index.html` と JSON を生成                                                                                                                                                                                                                                                                                                      |
| `bun run test:cloudflare`       | 実 workerd / D1 / SQLite Durable Objects / R2 / WebSocket における永続化・冪等再送・Hibernation 復帰・端末失効の検証                                                                                                                                                                                                                                                                  |
| `bun run test:deploy`           | デプロイスクリプトと設定生成の検証                                                                                                                                                                                                                                                                                                                                                    |
| `bun run test:e2e`              | 仮想 WebAuthn 認証器・D1・R2・実 UI を用いた操作・端末間フローの検証                                                                                                                                                                                                                                                                                                                  |
| `bun run test:pwa`              | 本番プレビューにおける CSP・API ルーティング・オフライン再読み込みの検証                                                                                                                                                                                                                                                                                                              |
| `bun run test:mutation:targets` | `@mizchi/mutator`（設定: [mutator.config.ts](../mutator.config.ts)、カスタム変異: [scripts/mutator/plugin.ts](../scripts/mutator/plugin.ts)、Browser Mode 用 setup: [scripts/mutator/browser-setup-plugin.ts](../scripts/mutator/browser-setup-plugin.ts)、等価判定: [mutator.accepted.json](../mutator.accepted.json)）で重要変異 104 件を `--only` 検証し、`.mutator/report` へ出力 |

- Browser Mode との互換性を保つため、`scripts/mutator/browser-setup-plugin.ts` で Node 依存を置き換えています。
- `fast-check` の失敗は出力される `seed` と `path` で再現できます。CRDT の破損・切断・サイズ超過・欠落履歴・配信順序・同期回復は決定的テストでも確認します。暗号文・復号後のサイズ上限は現行の仕様・実装を参照し、生成テストは小さな有効ブロックに限定します。専用ファジング環境の評価は [#19](https://github.com/kenshiro41/veylo/issues/19) を参照してください。
- ツール選定の詳細、固定 seed の反例・互換性調査、当時の監査結果は [過去の検証記録（固定コミット）](https://github.com/kenshiro41/veylo/blob/347cfababcde149d7c6727810a5cdfbd4bf28ef9/docs/VERIFICATION.md) に保存されています。

## 継続的な品質管理

- **日常・コミット前**: 必要なテストと `bun run check:static` を実行します。整形は `bun run format` でコミット前に適用し、PR CI はチェックのみを行います。Git フックのインストールを前提としません。
- **未使用・重複検査**: `bun run check:unused`（Knip、設定: [knip.json](../knip.json)）、`bun run check:duplicates`（jscpd、設定: [.jscpd.json](../.jscpd.json)）、`bun run check:duplicates:tests`（設定: [.jscpd-tests.json](../.jscpd-tests.json)）をルートの開発依存として管理し、週次・手動実行およびリリース前に検査します。
  - TanStack の生成ルート・Worker エントリ・動的ロード・テスト/設定ファイル由来の検出結果は実際の参照関係と照合します。公開契約・暗号処理・独立したテストの意図的な重複を考慮し、機械的な削除・共通化は避けます。
  - 初回検出結果を確認するまで PR・自動デプロイの必須条件には含めず、重複率の上限も初回計測を確認してから設定します。
- **定期監査・自動整形**: [dependency-audit.yml](../.github/workflows/dependency-audit.yml) により、`main` の依存設定変更時・週次・手動実行で脆弱性を検査します。`main` の週次・手動実行では整形を適用し、`bun run check:static` 成功後に追跡済みファイルへ差分がある場合のみ GitHub Actions bot が `main` へコミット・push します（ブランチ保護や競合で拒否された場合は失敗とし、強制 push は行いません）。アドバイザリ検出時は影響と修正版を調査し、通常の PR で修正します。
- **リリース候補**: ローカル検証は `bun run check:release` で一括実行できます。変異テストは独立した作業環境で別途実行し、性能関連の変更は [performance-verify Skill](../.agents/skills/performance-verify/SKILL.md) に従って同条件で変更前後を比較します。PR CI に重い検証は追加しません。

## テスト設計と障害注入

- 純粋な変換と境界条件は対象モジュールの隣で検証します。暗号は実 Web Crypto と独立した固定ベクトル、同期は実 IndexedDB と制御された通信を使います。API ルートテストで外部境界を置き換える場合も、永続化や認可の契約は workerd の統合テストで確認します。
- 復旧テストでは失敗の発生箇所を制御し、例外だけでなく保存済みデータ・履歴・outbox・カーソル・他利用者への副作用・再試行後の状態を確認します。
- 生成テストでは実行回数と `seed` を明示し、暗号学的乱数自体の検証を除いて再現可能な入力を使用します。
- E2E は実ブラウザでしか確認できない操作・端末間の動作に集中し、下位層で同じ条件を検証できる場合は下位層を優先します。失敗の隠蔽ではなく原因の解消を優先し、重い検証は変更範囲とリリース条件で選択します。

## 結果を記録する際の必須情報

- 対象の Git commit SHA / アプリ `version` / 実行日 / OS・Bun・Chromium のバージョン
- 実行コマンド・設定（件数、DB、認証器、環境変数）・成功/失敗/skip 件数・終了コード
- 実行環境の区別（Cloudflare 本番、ローカル workerd、モック、仮想認証器、実機 Passkey）
- 失敗の再現条件、既存 Issue との対応、新規起票した Issue 番号
- セキュリティとデータ保持の確認結果（失敗時の outbox・暗号文・カーソル・鍵世代を含む。機密情報や復号済み本文はログへ出力しない）

過去の成功件数は現行版の合否を保証しません。実行結果は対応する PR・Issue・commit に記録し、未完了検証は [GitHub Issues](https://github.com/kenshiro41/veylo/issues) を正本とします。
