# GitHub Actions 移行検証 (#242)

## Pilot

- Public 化と標準 runner の利用枠を確認した後、repository variable `NATIVE_CI_PILOT=true` を設定する。Private では設定しない。旧 provider は停止しない。
- PR tests の unit-tests が全選択 Job の成功（対象外のみ skipped）を判定する。release-candidate ラベルがある場合は同一 DAG で全検証を選択する。移行中のみ旧 release と provider 側の重複を許容する。
- `NATIVE_CI_E2E_SHARDS` は 1 / 2 / 4 のいずれか。未設定は 1。最速値は実測で決める。全 shard 成功を要求し、snapshot は自動更新しない。

## 比較記録

同一候補 SHA・同等の runner 環境で各構成の cold/warm を最低3回計測する。GitHub Actions の run / jobs API から queued/start/completed と steps の各時刻を取得する。外部側は provider の実測値を使用する。下記の項目を PR に記録する。

| 変更 | cache | E2E shards | queue | setup | build | test | wall-clock | runner-minutes | run URL |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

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

新 required check による強制保護、同一 SHA の全ネイティブ検証、release ラベル、週次検証、性能比較を実証してから最終 PR をマージする。旧外部実行を停止してから CircleCI / Semaphore のプロジェクト連携、不要な GitHub App/Deploy Key（他用途のものを除く）、external-ci-pilot environment と provider API token、EXTERNAL_CI_* / EXTERNAL_CIRCLE_* / EXTERNAL_SEMAPHORE_* の専用変数を削除する。FORMAT_APP_* や Cloudflare の既存設定は保持する。NATIVE_CI_PILOT は撤去後に不要。NATIVE_CI_E2E_SHARDS は保持する。

ロールバック時は外部 CI の設定・連携と旧 required context を復元し、強制保護を確認してから切替を戻す。移行前のコミットを記録し、必要に応じて撤去 PR を revert する。削除前に復旧に必要な設定を安全な管理経路へ記録し、token 自体をリポジトリや CI ログへ保存しない。
