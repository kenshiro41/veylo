# GitHub Actions 移行検証 (#242)

## Pilot

- Public 化と標準 runner の利用枠を確認した後、repository variable `NATIVE_CI_PILOT=true` を設定する。Private では設定しない。旧 provider は停止しない。
- PR tests の `native-required` が全選択 Job の成功（対象外のみ skipped）を判定する。release-candidate ラベルがある場合は同一 DAG で全検証を選択する。移行中のみ旧 release と provider 側の重複を許容する。
- `NATIVE_CI_E2E_SHARDS` は 1 / 2 / 4 のいずれか（移行時の比較開始値は 2、現行既定値は 4）。最速値は実測で決める。全 shard 成功を要求し、snapshot は自動更新しない。

## 比較記録

同一候補 SHA・同等の runner 環境で各構成の cold/warm を最低3回計測する。GitHub Actions の run / jobs API から queued/start/completed と steps の各時刻を取得する。外部側は provider の実測値を使用する。下記の項目を PR に記録する。

記録項目: 変更範囲、cache 状態、E2E shard 数、queue、setup、build、test、wall-clock、runner-minutes、run URL。

- docs-only / UI / runtime / release candidate、format push、失敗、取消、再実行を比較する。
- queue と install の重複、browser setup、CPU・メモリ、複数 PR の同時実行を考慮する。
- Visual は既存の Ubuntu 24.04 x64 とフォントで比較し、差異は原因を調査してから基準を変更する。
- performance のアーキテクチャ・マシン変更は別基準として測定する。旧数値と単純比較しない。
- Preview はまず1 Job 内でビルドを共有する。artifact 転送/並列再ビルドが実測で速い場合のみ変更する。

## 解除条件

全検証がネイティブで成功し、必須チェックの設定・失敗時のブロック・ラベル操作と実行時刻の比較を確認するまでは、旧 CI の停止・削除・required context の解除を行わない。

## Required check の移行

1. Public 化・無料枠を確認し pilot を有効にする。既存の必須チェックは維持する。
2. 同一 SHA で `PR tests / native-required` の実成功と、選択 job の失敗・取消・欠落時にブロックされることを確認する。GitHub の ruleset UI に表示される実際の context と GitHub Actions の発行元を確認して追加する。旧 context を解除する前に新 context が必須になっていることを確認する。
3. 新ルールでマージが制御されることを確認した後、旧 provider/native status と旧 release workflow の必須設定のみ解除する。残すべき他の必須チェックは維持する。
4. 後続の外部 CI 撤去 PR はこの確認後にのみマージする。移行に失敗した場合は旧必須 context を先に復元してから新 context を解除し、pilot を無効化する。

設定変更は管理者の手動操作とし、コードのマージだけで完了扱いにしない。

## 外部 CI の撤去（最終段）

新 required check による強制保護、同一 SHA の全ネイティブ検証、release ラベル、週次検証、性能比較を実証してから最終 PR をマージする。旧外部実行を停止してから CircleCI / Semaphore のプロジェクト連携、不要な GitHub App/Deploy Key（他用途のものを除く）、external-ci-pilot environment と provider API token、EXTERNAL_CI_* / EXTERNAL_CIRCLE_* / EXTERNAL_SEMAPHORE_* の専用変数を削除する。FORMAT_APP_*、Cloudflare Workers Builds の設定・資格情報・watch-path 同期に必要な変数とトークンは保持する。NATIVE_CI_PILOT は撤去後に不要。NATIVE_CI_E2E_SHARDS は保持する。

ロールバック時は外部 CI の設定・連携と旧 required context を復元し、強制保護を確認してから切替を戻す。移行前のコミットを記録し、必要に応じて撤去 PR を revert する。削除前に復旧に必要な設定を安全な管理経路へ記録し、token 自体をリポジトリや CI ログへ保存しない。

## 再実行とラベル

release-candidate の付与だけが追加の検証を要求する。その他のラベル付与イベントは別 concurrency group と別チェック名で即時 skip する。ラベル除去は検証の再起動を要求せず、明示的な release 証跡の照合時には live label がなければ拒否する。通常 PR は同じ workflow run の同一候補 SHA に対する成功済み Job を再利用でき、失敗 Job のみ再実行できる。release-candidate は prepare の attempt が一致しない場合に失敗するため、全 Job を再実行する。

取消は明示的な cancelled() step で失敗させる。native-required は prepare の attempt が有効で現在の attempt 以下であることを検証し、release-candidate では一致を要求する。完了済みチェックと workflow 取消との競合は GitHub の実際の ruleset で検証する必要があり、検証前の外部 CI 廃止は禁止する。

## 公開証跡

最終段の native-required 内にある release 専用 step は、release ラベル付きの全選択検証が同じ attempt で成功した場合だけ成功する。通常 PR の step skip は公開証跡にならない。明示的なリリース候補はマージ前に main の Verify native release workflow を PR 番号で実行して証跡を確認できる。最新候補と最新 run / attempt の全体成功、prepare、native-required、release 専用 step の実成功、live label を照合する。通常 run、部分再実行、取消、ラベル除去、候補変更は全検証の release 証跡として認めない。この照合は読み取り専用の時点確認であり、Workers Builds の起動条件や通常 PR のマージ条件を追加するものではない。

## 性能比較

既定は Ubuntu 24.04 x64。NATIVE_CI_ARM_JOBS に比較対象の job 名を空白なしのカンマ区切りで指定すると、その job だけ ARM64 へ切り替わる。Visual を含む preview と performance は x64 固定。NATIVE_CI_E2E_WORKERS は 2 または 4（既定 2）を指定できる。shard 数と workers の組合せは同一条件で比較し、最速値の採用は実測後に判断する。mutation 対象・閾値、Playwright の browser/OS/font 条件は維持する。

Mutation は全対象の preflight 後、1 / 2 / 4 shard へ重複なく分割する。`NATIVE_CI_MUTATION_SHARDS` の現行既定値は 4（移行時の比較開始値は 2）。各 shard は自身の全対象について従来の verdict を要求し、matrix 全体の成功を集約する。Vitest / E2E / A11y / Storybook / Mutation は headless shell を比較開始値とし、Visual と Performance は従来の Chromium を使用する。

最終段では旧 `unit-tests` の必須設定が解除済みであることを条件に `native-required` へ集約する。release 専用 step の実成功を明示的な release 証跡の判定に使用する。軽量の静的・CI 設定・コード分析は単一の依存導入で実行し、失敗後も独立項目を検査する。別の Workflow validation は撤去し、既存の actionlint はこの Job で実行する。無効な PR workflow は必須チェックが欠落するためマージ不可とする。

実際の GitHub Check Runs API で確認した必須 context は `native-required`、発行元は GitHub Actions（App ID 15368）。main の Ruleset は Active、Require a pull request before merging、Require status checks to pass、Require branches to be up to date before merging を設定し、bypass を許可しない。既存の保護を解除する前に新チェックの拒否を実証する。最終段で `unit-tests` と `actionlint` の旧必須設定を解除する際も新チェックを維持する。

選択フラグ一覧の正本は `.github/ci/selection-flags.json` とし、差分検出の全選択・集約ゲート・release 検証で共有する。scope 別の判定と Job 条件はそれぞれの実行箇所に置き、正本との不一致は回帰テストで検出する。

## Workers Builds の維持

- 本番の Git 連携、main の自動公開、build/deploy command、既存の資格情報・deploy hook、watch-path 同期は #242 の変更対象外とする。新たな手動公開経路や production Environment は追加しない。
- 通常 PR は差分に応じた `native-required` を main の strict up-to-date ruleset で強制する。明示的な release-candidate は全検証を同じ DAG で要求し、通常 PR の成功を全検証の証跡に代用しない。Workers Builds は通常の main 更新でも従来の build command による検査後に公開する。
- [Cloudflare の公式仕様](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/) では本番ブランチへの push で build command の後に deploy command を実行する。[Builds API](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/) は build 履歴の参照・取消を提供するが、異なる build 間でカスタム DB 移行と Worker 公開が原子的に直列化される保証は確認できていない。
- 実際の Builds 履歴・本番ブランチ・コマンド・取消時の状態を管理者が確認する。前の公開が完了するまで次の本番変更を統合しない運用とし、取消・timeout・DB 移行後の失敗ではリモート側の操作完了と Worker / DB の状態を確認してから復旧する。競合を防ぐプラットフォーム保証が未確認であることを記録する。公開経路自体の再設計は別の設計判断とする。
