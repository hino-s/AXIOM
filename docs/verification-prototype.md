# コミット検証の実験

基準は `c8bb7ae`。検証ルールを実装側の変更から切り離し、一時 Git リポジトリで「検証を通過したコミットだけが完了に進む」という条件を実行した。[Lauren Tan の講演](https://www.youtube.com/watch?v=O_zcc6Xl12g)・[pstack の実験手順](https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/playbooks/prototype.md)

## リポジトリで確認した現状

| 領域               | コードと設定で確認した挙動                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Orchestrators      | Node のランナーが有効な Symphony インスタンスを起動し、子プロセスが終了すると既定で5秒後に再起動する。Watcher は Symphony の状態を読み、Linear と照合し、Slack 表示と SQLite の状態・イベント履歴を更新する。[ランナー](../watcher/src/symphonies/runner.ts)・[Watcher の1サイクル](../watcher/src/watcher/run-once.ts)                                                                                                                                                                                                             |
| Linear と起票      | Symphony は workflow のアクティブ状態を選別し、Watcher は実行対象から外れた非終端チケットも定期照合する。終端判定は workflow の終端・アクティブ指定を Linear の状態種別より優先する。Slack から既存の GitHub PR を取り込んで起票する経路と、Linear の状態を手動更新する経路がある。[起票](../watcher/src/integrations/linear/take-pr.ts)・[状態判定](../watcher/src/domain/linear.ts)・[Slack 状態操作](../watcher/src/slack/status-actions.ts)                                                                                     |
| Workspace と再試行 | Symphony はチケットごとに workspace を作り、パス境界を検証し、初回フックで clone できる。中断や停滞はチケット単位で再試行する。`max_turns` は1回の実行の上限で、`max_retry_backoff_ms` は待機時間の上限。検証失敗を起点とするチケット全体の試行予算は、この再試行経路からは確認できない。[Workspace](../symphony_template/elixir/lib/symphony_elixir/workspace.ex)・[Orchestrator](../symphony_template/elixir/lib/symphony_elixir/orchestrator.ex)・[AgentRunner](../symphony_template/elixir/lib/symphony_elixir/agent_runner.ex) |
| GitHub の既存保証  | `customize` workflow は最新 SHA とチェックの結果をエージェントに確認させて `In Review` に進む。人の承認で `Merging` に進む。Watcher は SHA ごとにレビュー通知を管理し、競合または未処理のレビューコメントを機械的に再キューする。これらの通知と再キューは後続実験で再利用を検討できる。[Workflow](../overlays/customize/workflow.patch)・[通知](../watcher/src/watcher/review-ready.ts)・[再キュー](../watcher/src/watcher/review-comments.ts)                                                                                      |
| GitLab と完了      | VM 手順では SSH の push option で MR を作成し、エージェントが `.gitlab-ci.yml` と `AGENTS.md` からローカルの確認コマンドを選ぶ。手順上、エージェントは GitLab CI の結果を取得できず、人が MR をマージして Linear を `Done` にする。追跡側の PR 詳細取得は GitHub 用で、上流 Symphony に同梱の GitLab コードはこの `tracker.kind: linear` の運用手順と別の経路。[VM 手順の workflow と CI 例](vm-setup-runbook.md#11-phase-7--workflowmd)・[PR 状態同期](../watcher/src/watcher/pull-request-status-sync.ts)                         |
| 静的・実行時検証   | Watcher の GitHub CI はフォーマット、lint、型チェック、未使用検出、テストを実行する。実行時には設定検証や Linear 側の状態名照合がある。GitLab VM 手順の対象リポジトリ向け CI 例は型チェック、lint、ビルド。[Watcher CI](../.github/workflows/watcher-ci.yml)・[設定検証](../watcher/src/config/validation.ts)・[VM 手順の CI 例](vm-setup-runbook.md#12-5-agent-gitlab-ciyml)                                                                                                                                                       |

ローカルの `data/` と `symphonies/` に実行ログ、SQLite DB、生成済みインスタンスは見つからなかった。GitLab の実設定、保護ブランチとマージ条件、Hermes の起票・連携経路、OKD のデプロイと復旧、障害の頻度は未確認。OKD は VM 手順に CI 基盤とプレビュー環境の候補として記載されている。

上流 Symphony の `linear_graphql` は GraphQL mutation を受け付ける。将来 `Done` を検証結果に結びつけるには、Watcher の自動更新だけでなく、エージェント用資格情報と Slack の手動状態操作でも同じ条件を強制できるか確認する必要がある。[Linear ツール](../symphony_template/elixir/lib/symphony_elixir/linear/agent_tool.ex)・[Slack 状態操作](../watcher/src/slack/status-actions.ts)

履歴上は `5ff768b` がレビュー移行前のチェック待機、`f15b68a` と `6a6c51b` がレビュー再キューの上限、`23fca8b` と `0a5ea0f` が polling 失敗と終端状態の扱いを修正している。現行のレビュー再キューはコメントのタイムスタンプと競合を判定し、過去の上限実装を現行ポリシーとしては扱えない。現在のテストには一時的な poll エラーからの復帰と、連続エラーでの停止の両方がある。これらは履歴とテストに現れた失敗類型であり、運用頻度はログでの確認が必要。[Polling テスト](../watcher/src/watcher/runner-polling.test.ts)・[終端復旧テスト](../watcher/src/watcher/runner-terminal-recovery.test.ts)

## 再現と結果

リポジトリルートで実行する。Node 24.22.1 と Git 2.44.0.windows.1 で確認した。最初のコマンドは既存挙動のベースラインで、2つ目のコマンドは一時 bare Git リポジトリを生成し、テスト終了時に削除する。いずれも npm パッケージと外部サービスの認証を必要としない。

```sh
node --conditions=test --test watcher/src/domain/linear.test.ts watcher/src/watcher/diff.test.ts watcher/src/slack/take-pr-parsing.test.ts watcher/src/integrations/github/pull-requests.test.ts
node --test --test-reporter=tap scripts/verification-prototype/gate.test.mjs
```

既存の4ファイルは33件成功。`watcher/` で全体を直接起動した結果は118件成功、26件が依存モジュールの読み込みエラー。pnpm 11.25.0 のオフラインインストールは `ERR_PNPM_NO_OFFLINE_META` で止まったため、全体のテスト、型チェック、lint、フォーマットの成否は未確認。

[検証コード](../scripts/verification-prototype/gate.mjs) は登録済みタスクに対して、候補コミットの完全な SHA を入力に取る。候補の親がその時点の `main` と一致し、差分が `calculator.json` だけで、通常の非実行ファイルとして固定の4入力すべての期待値を満たす場合に限り、旧 SHA を指定して `main` を fast-forward する。`done` への遷移は ref 更新の成功時だけ発生する。試行予算はチケットごとに初回を含む2つの異なる SHA。同一 SHA の再送は試行を消費しない。

[実験テスト](../scripts/verification-prototype/gate.test.mjs) は6件成功。TAP の診断出力に、ポリシー版、タスク、試行番号、候補 SHA、検証時のベース SHA、検証結果、ref 更新結果を記録する。

| ケース              | 観測した結果                                                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 失敗 → 修正         | `32259cca…` は期待値不一致で `retry`、`main` は維持。`6b6256a4…` は2回目で合格し、`main` を同 SHA に更新して `done`。再送で追加試行なし。 |
| 予算切れ → 別タスク | `LAB-1` の2回目は JSON 不正で `isolated`。同タスクに合格候補を送っても状態は維持され、`LAB-2` は同じ候補で初回に `done`。                 |
| 対象外の差分        | 保護対象の変更とファイルの実行ビット変更を拒否。                                                                                          |
| 古いベース          | 別タスクの更新後、旧ベースから作った候補を拒否。                                                                                          |
| 公開時の障害        | Git の ref ロックで更新を失敗させると、検証合格でも `retry`。                                                                             |
| 入力境界            | 未登録のタスク、偽の合格結果を含む入力、ブランチ名による提出を拒否。                                                                      |

## 設計判断と次の実験

- **採用**。検証ポリシーを候補ツリーの外に置き、候補の実データと SHA を検証し、検証時のベースが有効な場合にだけ状態を進める。失敗結果と再試行数はチケット単位で扱う。
- **棄却**。エージェントが申告した成功、以前のコミットの成功、ref 更新前の検証成功を完了条件にする案。入力境界・旧ベース・ref ロックを使った実験で、先に完了させると保証が崩れることを確認した。
- **実験の境界**。提出役は fixture で、検証器と同じ実行ユーザーを使う。候補は Git のデータとして読み取る。実エージェントのプロセス・資格情報の分離、再起動後の予算と証拠の永続化、GitLab・Linear・OKD をまたぐ反映と復旧は未検証。
- **次の不確実性**。隔離 GitLab プロジェクトで、候補の変更から独立した CI ポリシーを実行し、実装アカウントから対象ブランチへの直接 push やゲートの変更が拒否されるかを確かめる。MR の head・対象ブランチが変わった場合に古い結果でマージできないことも確認する。その後、既存の `task_events` に証拠と試行を保存し、Linear の `Done` 更新を検証側の権限で制御できるかを調べる。OKD 側の完了条件は、実際のデプロイ識別子とヘルス情報を取得できることから検証する。
