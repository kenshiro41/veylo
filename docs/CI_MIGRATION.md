# GitHub Actions 移行検証 (#242)

## Pilot

- Public 化と標準 runner の利用枠を確認した後、repository variable `NATIVE_CI_PILOT=true` を設定する。Private では設定しない。旧 provider は停止しない。
- PR tests の unit-tests が全選択 Job の成功（対象外のみ skipped）を判定する。release-candidate ラベルがある場合は同一 DAG で全検証を選択する。移行中のみ旧 release と provider 側の重複を許容する。
- `NATIVE_CI_E2E_SHARDS` は 1 / 2 / 4 のいずれか。未設定は 1。最速値は実測で決める。全 shard 成功を要求し、snapshot は自動更新しない。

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

## 再実行とラベル

release-candidate の付与だけが追加の検証を要求する。その他のラベル付与イベントは別 concurrency group と別チェック名で即時 skip する。ラベル除去は検証の再起動を要求せず、公開時の live label 照合で拒否する。部分再実行では prepare の attempt が一致しない場合に失敗するため、全 Job を再実行する。
