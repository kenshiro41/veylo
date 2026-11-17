# Oxlint・Effect監査と性能改善

実施日: 2026-11-18。基点: `9a0b3e9`（0.1.60）。対象は両アプリ、8パッケージ、実行スクリプト、テスト。修正リリースは0.1.61。

## Lintと調査結果

`.oxlintrc.json` と `scripts/run.ts` を確認し、通常Lintと型情報付きLintをリポジトリ全体へ実行した。開始時点ですでに両方とも違反0件だった。したがって今回修正した既存Oxlint違反は0件で、ルール別・ファイル別の既存違反もない。過去の監査記録の82件・372件は今回の検出数に含めない。

設定・対象除外・抑制は変更していない。complexity 10 classic / max-depth 3、Hooks、Promise、unsafe操作、type import、動的コード実行の禁止を維持した。新しい型アサーション、非null断言、依存パッケージは追加していない。

| 対象 | 確認と判断 |
| --- | --- |
| core / ページ一覧 | 親検証の祖先ごとの配列検索と、到達済みページまで含めた再ソートを改善 |
| React UI全体 | 全Effect、フォームの状態所有者、key、派生値、イベント処理、購読範囲を確認。描画中のY.Doc変更と実測した不要な描画・State更新を修正 |
| CRDT / WebSocket / 同期 | 文書の検証・破棄、接続と再接続、書込み列、ACK、outbox、隔離、カーソル、ロック世代を確認。転送・統合・認証の順序を維持 |
| storage / db | IndexedDBトランザクション、D1 CAS / trigger、取得件数・バイト上限、認可と永続化を維持 |
| crypto / auth / API | KDF、AAD、鍵破棄、Passkeyとセッション、再認証、端末・ワークスペース認可、入力検証を維持 |
| バックアップ / Notion / 運用 | 旧形式、検証後の原子的保存、サイズ制限、非同期処理の後始末、既存品質コマンドを確認 |

## 実装変更

- `assertParent` は祖先を探すたびの `Array.find` を一時Mapの参照に置換した。親なしの場合はMapを作らない。同じIDが重複する入力でも最初の要素を使う従来の挙動を保持した。
- `orderedPages` は根からの走査で全ページへ到達した場合、追加の全件ソート・走査を省いた。孤立・循環ページは未到達分だけを従来の順位で処理する。
- エディタの `prepareBody` は共有Y.Docを書き換えるため、描画中の呼出しを `[page]` のEffectへ移した。Suspenseで採用されない描画は文書を変更せず、コミット後に冪等に準備する。
- Sidebarを `memo` の既定のprops比較で保護し、Workspaceから渡すパネル操作を `[panel]` の `useCallback` で安定させた。ページ一覧・クラウド表示・ワークスペース選択の独自ストア購読と、検索などのローカルStateは維持する。
- ドラッグ位置のIDと前後関係が同じ場合は既存のStateを返し、新しいオブジェクトによる再描画を省いた。位置が変わった場合とドロップ時の保存は従来どおり実行する。

公開関数の引数・戻り値、UIのprops契約、API、DBスキーマ、暗号・バックアップ・CRDT・同期の形式版は変更していない。キャッシュ基盤、並列処理、追加通信、汎用ラッパーは導入していない。

## 全Effectの評価

[React公式「You Might Not Need an Effect」](https://react.dev/learn/you-might-not-need-an-effect)、[useSyncExternalStore](https://react.dev/reference/react/useSyncExternalStore)、[イベントとEffectの分離](https://react.dev/learn/separating-events-from-effects)を参照した。表示用の派生値は描画時に求め、実測した重い計算だけをメモ化する。利用者の操作はイベントで実行し、Effectは外部システムとの同期と後始末に使う。

製品ソースを全検索し、既存の `useEffect` 17か所をすべて評価した。`useLayoutEffect` / `useInsertionEffect` や別名のEffect呼出しはない。以下は各呼出し単位の判断で、追加したY.Doc準備の1か所を含め最終的には18か所。

| 呼出し元 | 依存関係 | 必要性と後始末 |
| --- | --- | --- |
| `app.client` | `[]` | 外部ストアの選択変更というイベントで履歴・削除ダイアログを閉じる。URL遷移や別の操作からの選択も対象。解除関数を返す。表示用ストア値のコピーではないため維持 |
| `sidebar.client` / PageTree | `[]` | 外部の選択変更で祖先の折りたたみを解除し、その結果を保持する。毎描画の派生値にすると手動の折りたたみと選択後の状態維持が変わる。最新ストアから読み、購読解除を返すため維持 |
| `use-page-navigation` | `[router]` | Router履歴と外部ストアを同期。切替処理の直列化、有効フラグ、2購読の解除が必要なため維持 |
| `use-page-links` | `[resources]` | ダウンロードのタイマー・Blob URL・非同期完了の世代を画面離脱時に破棄。リンク操作自体はイベントにあるため維持 |
| `use-async-action` | `[]` | 外部Promise完了後の成功表示・完了コールバックを画面離脱後に実行しないための寿命管理。送信はイベントにあるため維持 |
| `devices.client` | `[cloud, approved]` | 認証状態に対応するブラウザ内GET。AbortControllerで取得とState更新を中止。端末操作と再取得は操作イベントにあり、維持 |
| `panels.client` / HistoryDialog | `[itemId]` | IndexedDB等から履歴を非同期取得。有効フラグと選択ごとのkeyで古い結果を抑止。取得結果はpropsから導出できないため維持 |
| `panels.client` / ConflictsDialog | `[]` | 表示時に競合を取得し、離脱後の結果を無視。解決後の再取得は解決イベントにあるため維持 |
| `notion-import.client` | `[]` | ファイル解析・暗号化保存後の完了表示を離脱後に行わないための寿命管理。解析と保存はファイル・ボタンイベントにあり、維持 |
| `components.client` / ErrorNotice | `[error]` | DialogがDOMへ反映された後にPopoverを上層へ表示。requestAnimationFrameを取り消す後始末を維持 |
| `turnstile.client` / TurnstileChallenge | `[]` | APIクライアントの外部ハンドラーを登録・解除し、離脱時は待機中の確認を中止。外部からの要求に対応するため維持 |
| `turnstile.client` / TurnstileWidget | `[challenge]` | 外部スクリプト・ウィジェット・期限タイマーの生成と破棄。トークン送信はウィジェットのイベントにあるため維持 |
| `editor.client` / ページ監視 | `[item.id, cloud, approved]` | 表示ページのWebSocket接続をクラウド・承認状態へ同期し、接続を閉じる。ワークスペース切替はWorkspaceのkeyで再マウントされるため維持 |
| `editor.client` / 本文保存 | `[editor, item.id, resources]` | BlockNote購読、450msの保存、外部イベント、未保存本文のflush、Blob URL解放。依存が変わると旧資源を解放する責務を維持 |
| `use-app-lifecycle` / 初期化 | `[]` | IndexedDB・認証状態の初期化と本番Service Worker登録。初期化Promiseの共有と既存の失敗処理を維持 |
| `use-app-lifecycle` / 寿命管理 | `[onLocked]` | 自動ロック・定期同期・復帰・オンライン・離脱の外部イベントとタイマー。購読解除・タイマー停止が必要なため維持 |
| `useTheme` | `[dark]` | React状態をDOM属性とlocalStorageへ同期。初回適用も必要で、派生Stateではないため維持 |
| `editor.client` / Y.Doc準備（追加） | `[page]` | 共有文書のrichText切替をコミット後に行う。冪等な外部文書の変更で、React Stateの追加更新は発生しない |

表示用ストア値は既存のZustand `useVault(selector)` に任せる。導入済みZustand 5.1.0の実装も `useSyncExternalStore` を利用しており、Effectで値をStateへコピーする購読は追加しない。ページ順・タグ・検索結果・選択ページ・作成段階・共有状態・busy等の派生値に不要なEffectはなかった。

フォームは既存の所有コンポーネントとkeyで初期化し、保存・送信・招待・復元・競合解決はイベント内で実行する。機密データを扱う取得をSSR loaderへ移さず、ブラウザ側のEffectと中止・有効性検査を維持した。既存Effectの削除による改善を目的化せず、測定で確認した描画とState更新を減らした。

## 性能比較

Linux x64 / Bun 1.4.4 / React 19.3.1 / Playwright Chromium。変更前後とも同じ入力とスクリプトを使用した。

### 階層処理

`bun scripts/benchmark-hierarchy.ts` は3回のウォームアップ後、9回の中央値を出力する。基点のcoreソースと同じ依存を一時ディレクトリーへ配置し、同一スクリプトで変更前も計測した。入力生成は計測外で、結果の件数・先頭・末尾をassertしている。単位はms。

| 処理 | 1,000ページ 前 → 後 | 10,000ページ 前 → 後 |
| --- | --- | --- |
| 全祖先の検証 | 2.019 → 0.177 | 206.191 → 1.579 |
| 祖先が1つの検証 | 0.004 → 0.049 | 0.037 → 0.610 |
| 深い階層の順序計算 | 0.490 → 0.398 | 3.866 → 2.431 |
| 全ページが根の順序計算 | 0.352 → 0.308 | 4.624 → 2.840 |

親検証はNページ・H祖先に対して O(N×H) から O(N+H) になり、1万階層では約131倍速い。一時Mapの構築にO(N)メモリが必要で、祖先が1つだけのケースは逆に遅くなった。親なしは早期returnでMapを作らない。順序計算は根から到達できる深い階層で不要な O(N log N) の全件ソートを除去した。大量・深い階層の上限時間を改善する変更で、すべての入力が速くなるとは主張しない。

3ページの親グラフ64通り×入力順6通りの384ケースでも、変更前後の順序・親検証の結果と例外・入力不変性を直接比較して一致を確認した。恒久テストには1万階層、循環、孤立、順位、重複ID時の最初の親を追加した。

### React描画とイベント

`bun run test apps/web/src/ui/workspace-render.test.ts --reporter=verbose --silent=false` で再計測できる。100ページを表示し、選択を3回ウォームアップ後に10回変更した。ワークスペース選択欄は実コンポーネントを利用し、文書本体のみスタブにしてSidebar / Workspaceの処理を分離した。

| 同じ操作 | 変更前 | 変更後 |
| --- | --- | --- |
| 10回の選択変更による選択欄のrender呼出し | 10 | 0 |
| 同操作のProfiler commit | 10 | 10 |
| 同操作のactualDuration中央値 | 13.8ms | 9.6ms |
| 同じ位置へのdragover 10回（1フレームずつ）のProfiler commit | 10 | 2 |
| 同操作のactualDuration合計 | 13.1ms | 1.3ms |

選択ページと一覧のハイライトは10回とも更新し、独立したワークスペース更新も反映される。ドラッグの前後位置が変わる場合は引き続き表示を更新する。同値StateでもReactが追加の描画処理を行う場合があるため、commit数を0や1に固定していない。時間に対する合否基準は設けず、回数の削減と公開動作を回帰テストで検証する。

これは開発ビルドの局所測定であり、暗号化・BlockNote本体・ネットワーク・本番端末を含む操作時間ではない。CPUやJITの変動があり、本番の遅延・料金・スループットへの倍率は主張しない。

## テストと互換性

追加テストはcore 3件、エディタ2件、React描画3件の計8件。エディタのSuspense中の文書変更と、選択欄の不要な描画、同位置dragoverの更新は、修正前にテストが失敗することも確認した。Strict Mode・テーマ再描画・ワークスペース更新も検証した。

変更前のUnit / Integration / UIは663件成功、通常・型情報Lintと型チェックも成功。初回E2Eの認証関連3件は未準備のローカルD1で失敗したため、既存の3マイグレーションをローカルへ適用した。以後の全体E2Eで37件成功を確認した。リモートDBや本番環境は変更していない。

| 検証 | 最終結果 |
| --- | --- |
| `bun run lint` / `bun run lint:types` | 両方0件。型情報付きJSON出力でも104ファイル・160ルール・diagnostics空配列 |
| `bun run typecheck` | 106ファイル成功 |
| `bun run test:coverage` | 28ファイル・671件成功。Statement 89.53% / Branch 86.39% / Function 85.76% / Line 90.70%。全体・重要ファイル別の既存基準を達成 |
| `bun run ci` | 型チェック、両Lint、デプロイスクリプト25件、実workerd / D1 / R2 / WebSocketを含む19件成功 |
| `bun test --preload ./scripts/bun-compat.ts scripts/security-audit.test.ts` | 実署名・認可競合等の66件成功 |
| `bun run test:e2e` | 37件成功。通常実行で除外するPWA 2件は次行で実行 |
| `bun run test:pwa` | 内部の `bun run build` でclient・Worker・公開シェルの生成成功。CSP・API非キャッシュ・オフライン再読込の2件成功 |
| 変異テスト事前検査 | 既存96対象の一致、検査スクリプト2件成功。変異テスト全実行は今回行っていない |
| 整形・差分・ロックファイル | 変更TS / JSONのOxfmt検査、`git diff --check` 成功。`bun install --lockfile-only --ignore-scripts` は483パッケージを確認し、lockfileの変更不要 |

認証・E2EE・鍵管理、CRDTの重複・逆順・並行編集と収束、WebSocket切断・再接続、オフライン編集と復帰、D1 / R2 / Durable Objects永続化、端末失効・セッション終了と書込みの競合、復旧・バックアップ・旧データ互換を既存テストで確認した。パスキーは仮想認証器と実署名テストを使用した。

## 残存課題と検証範囲

既存の `request<T>` の一部補助応答の実行時スキーマ不足や、大きな `vault.client` の責務は [既存監査](REFACTORING_AUDIT.md#残存課題)の条件で管理する。暗号・同期の仕様変更や、測定のないI/O並列化・保存形式変更は行わない。

実機Passkey、Safari / Firefox、低メモリ端末、本番Cloudflare、長時間・大規模負荷、独立した暗号監査は未検証。React Compilerは導入されていないためCompiler自体の実行検証はしていない。Hooks検査、描画純粋性の回帰テスト、Strict Mode、実ブラウザの動作を今回の互換性の根拠とする。
