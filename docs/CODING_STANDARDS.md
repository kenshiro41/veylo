# コーディング規約

## 判断の順序

正しさ、単純さ、可読性、型安全性、保守性を優先する。まず必要性と既存実装を確認し、標準API、フレームワーク、導入済み依存で解決できるなら使う。具体的な重複や責務の問題がなければ新しい層・設定・依存を追加しない。短さより、入力から副作用まで追えることを重視する。

変更前に呼出し元、公開API、テスト、永続化形式を読む。変更単位は一つの振る舞いまたは責務に絞る。形式変更は通常のリファクタリングに混ぜず、互換性と移行を別途設計する。

## TypeScriptと境界

Worker型は必要な場所からtype importし、ブラウザやBunへグローバル展開しない。Drizzleが要求するD1のグローバル型だけは `worker-types.d.ts` で提供する。ローカル変数は推論し、公開関数・境界・状態の契約には型を付ける。

HTTP、WebSocket、JSON、IndexedDB、バックアップ、復号結果は外部入力として扱う。必要な範囲を `unknown` で受け、Zodまたは型ガードで検証する。`request<T>` の型引数だけでは実行時の検証にならない。

```ts
const input: unknown = await response.json();
const mutation = mutationSchema.parse(input);
if (mutation.item.vaultId !== vault.id) throw new Error("保管庫が一致しません");
```

形式の検証と、所有者・Vault・鍵世代などの意味の検証を両方行う。nullは「値がない」、空配列は「該当なし」など既存の契約に合わせ、意図しない既定値で破損を隠さない。

複数条件で意味が変わる結果は判別可能なUnionで表す。独立したBooleanを増やして不可能な組合せを作らない。

```ts
type PushResult =
  | { ok: true; event: SyncEvent }
  | { ok: false; item: EncryptedItem; version: number };
```

## 制御フローと関数

ガード節で処理対象外と異常系を先に扱い、正常系を左から読める形にする。条件を隠すだけの関数で制御フローの複雑さを回避しない。

```ts
if (!row) return;
if (row.item.vaultId !== vault.id) throw new Error("保管庫が一致しません");
await save(row.item);
```

関数は「ACKを照合する」「確認済み版を保存する」など意味のある単位で分ける。長い処理を行数で切ったり、一度しか使わない処理に汎用フレームワークを作ったりしない。判断と副作用の順序、トランザクション、後始末が分割後も追えることを確認する。

## モジュールと再利用

依存方向は [ARCHITECTURE.md](ARCHITECTURE.md) に従う。UIは入力と表示、applicationはユースケース、coreはページの規則、sharedは転送形式、storage/dbは永続化、api-clientは通信、syncは同期手順を所有する。UIから暗号鍵やDBを直接操作しない。APIからSQLを直接組み立てない。

同じ意味のビジネスルールは所有するモジュールへ集約する。似た構文でも、認証条件や互換性の意味が異なれば統合しない。共有は実際の利用箇所が必要とする最小の公開APIに留め、内部ヘルパーはexportしない。独立した React Hooks とそのテストは `apps/web/src/ui/hooks` に配置し、単一コンポーネント専用の Hook はそのコンポーネントと同じファイルに置く。Web の application と UI は機能別のサブディレクトリに関連する実装・専用テストをまとめる。共通基盤・複数機能の統合点・公開窓口は各レイヤー直下に置く。機能単位の整理では既存ファイル名と公開 API を維持する。

## エラーと回復

失敗は対応できる層で処理する。境界で形式エラー、ドメインで不正な操作を拒否し、UIで利用者に伝える。未知の障害を成功・空配列に変換しない。フォールバックは旧形式やオフラインなど仕様上の理由と回復条件がある場合に限る。

```ts
try {
  return await loadRemote();
} catch (error) {
  if (!(error instanceof ApiError) || error.status !== 404) throw error;
  return undefined; // 存在しない場合だけ新規作成へ進む。
}
```

書込み列の回復用catchと、呼出し元へ返すPromiseを分ける。保存失敗を呼出し元へ伝え、outboxと復旧可能な暗号文を保持する。ロックの後始末は保存失敗でも実行する。ログは既存の固定イベントコードを使い、例外本文・SQL・鍵・平文・トークンを渡さない。

## 非同期処理とリソース

非同期処理の失敗を呼出し元または適切な回復処理へ伝える。イベントハンドラーには既存の `run` / `useAsyncAction` / `syncInBackground` を使う。

通信は既存の期限・中止を維持し、再送は同じmutation IDで行う。リトライは既存のバックオフと上限を守り、権限喪失では停止する。新しい並行処理・キャッシュは実測や要件があるときだけ追加する。

ロックや画面離脱をまたぐ処理は世代番号・有効フラグで完了を検査する。鍵Map、Y.Doc、WebSocket、タイマー、イベント購読、Blob URLは取得した責務で解放する。

```ts
const epoch = generation;
const value = await decryptItem(key, item);
if (epoch !== generation) throw new Error("保管庫はロックされています");
```

## 状態とReact

永続化された暗号文とoutbox、メモリ内の復号済み文書、UIの入力状態の所有者を明確にする。派生値は計算する。フォームを切り替えるときは適切なkeyや所有コンポーネントで入力を初期化する。

effectは外部との購読・同期と後始末に使う。コールバックは最新値が必要な理由を明確にし、不要なref・memoを増やさない。

編集は `updatePage(id, changes)` に変更した値だけ渡し、遅延保存が古いタイトルやタグを上書きしないようにする。世代・変更連番・単一の書込み列で順序を守り、同期失敗を成功表示しない。

## 命名とコメント

変数・関数はcamelCase、型・コンポーネントはPascalCase。既存のファイル名（`*.client.ts(x)`、`use-*.ts`、`*.test.ts`）を維持する。Booleanは `approved` / `pending` / `is...` / `has...` など判定内容が分かる名前にする。`data` / `result` は近い範囲に限り、役割が違う値には名前を付ける。

コメントは設計意図、互換性、セキュリティや実行環境の制約を説明する。処理の逐語訳は不要。公開APIで型と名前だけでは伝わらない制約にはJSDocを付け、変更時に説明も更新する。

## 効率とテスト

適切なMap/Setや既存索引を使うが、測定せずキャッシュ・バッチ・並列化を追加しない。サイズ上限・I/O回数・Cloudflareの制限を保つ。変更前後で同じ入力、出力、保存内容、失敗時の状態を比較する。

公開動作をテストし、正常系・異常系・境界値を含める。データ損失、権限境界、非同期競合の修正には回帰テストを付ける。テストは独立したDB、確実な後始末、制御された時計・通信を使用し、内部ヘルパーの実装をなぞらない。既存のカバレッジ基準を下げない。

変更の影響範囲に応じた検証は [VERIFICATION.md](VERIFICATION.md) に従う。ソース文字列に依存する変異テストは対象の一致を再確認する。

## 品質コマンドと設定

Lintルール・閾値・例外は `.oxlintrc.json`、TypeScriptの型検査設定は各 `tsconfig.json`、整形はルート `vite.config.ts` の `fmt` を正本とする。設定値は文書に転記しない。`scripts/run.ts` がLint設定を明示的に選択する。

Lint例外は必要なルールと対象ファイルに限定して `overrides` で管理する。インラインのLint抑制コメントは禁止する。既存の品質基準を満たすための実装改善を優先する。

検証コマンドと実行記録は [VERIFICATION.md](VERIFICATION.md) を参照する。Lintで証明できない認可・暗号・競合の正しさは [SECURITY.md](SECURITY.md) の不変条件とテストで確認する。

最終レビューでは、要求外の変更、不要な抽象化や依存、検証の弱化、形式や公開動作の変更、エラーや後始末の欠落がないか確認する。残す課題の登録・優先度は [AGENTS.md](../AGENTS.md#発見した課題の管理) に従う。進捗や未対応TODOの正本はIssueとし、仕様書・ADRには実装済みの契約と採用判断を記録する。

## ドキュメントの更新

`ARCHITECTURE.md`、`AUTHENTICATION.md`、`SECURITY.md`、`STATE_OWNERSHIP.md`、`SYNC_STATE_MACHINE.md` は現行実装の契約を記載する。設計上の重要な選択は現行の設計文書に理由・制約・トレードオフを残す。作業履歴や詳細な比較結果は通常参照する仕様書と分離し、性能計測結果は [performance-verify Skill](../.agents/skills/performance-verify/SKILL.md) の記録方法に従う。

調査で発見した残件はGitHub Issueへ移し、解消済みの監査ログや一時ロードマップを現行仕様の情報源にしない。過去の監査証拠はGit履歴の固定コミットで参照できる。ファイルを統合・削除するときはREADMEや他の文書からの相対リンクを更新する。
