# Experiment 04A — 自律状態照合

Experiment 01〜03 の証拠を起点に、既存 Watcher の `task_events` を使って、予算切れからの再照合、タスクの現在世代の判定、Linear との境界を試した。作業中のタスクと既存の GitHub 関連処理は同じイベントストアを使用する。新しいテーブルや常駐サービスは追加していない。[Experiment 01](verification-prototype.md)・[Experiment 02](gitlab-trust-boundary.md)・[実機証拠](gitlab-trust-boundary-evidence.json)・[Experiment 03](gitlab-reconciliation.md)・[実機証拠](gitlab-reconciliation-evidence.json)

## A — 予算切れからの回復

通常の照合を3回開始しても確定できなければ、`exhausted` を記録する。その時刻から5分後に1回、前回の復旧照合開始から30分後と120分後に各1回だけ追加で読む。起動時の時刻やイベントの受信順を基準にせず、すべての開始時刻を SQLite から復元する。途中で確定すると残りの読み取りを打ち切る。6回とも確定しない Intent は `read-budget-exhausted` となる。復旧窓の後に成立したマージは今回の自動照合の対象外。これにより、一時障害から自動で回復する範囲と、長期障害で費やす上限を明確にした。[照合処理](../watcher/src/watcher/gitlab-reconciliation.ts)

実 GitLab では、ループバックプロキシから特定 MR の GET だけに 503 を返した。通常予算切れ後に検証側が実際の Merge API を実行し、GET を復旧させると、別プロセスで再開した Watcher が自動的に確認した。スケジュールの時刻だけをテスト時計で進め、MR、対象コミット、祖先関係は実 GitLab から読み取った。障害を継続させた別の Intent は通常3回と復旧3回で止まり、他タスクは確定した。Watcher の GitLab リクエストは GET だけだった。[実行証拠](gitlab-autonomous-state-evidence.json)

GitLab CE 19.4.12（`4030a7c0930`）の隔離プロジェクト ID `2` で、11の Node プロセスが同じ SQLite を順に開いた。Watcher の GitLab リクエストは GET 31件、書き込み0件だった。Watcher 用 `read_api` トークンで別途送った Merge リクエストは HTTP 403。

| 観測                           | 結果                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| 通常照合を使い切った後に再起動 | 最初の復旧時刻に達するまでは GET 0件。再配信で通常予算は増えなかった。                                           |
| 予算切れ後に MR がマージされる | コミット `db51c15d…` を復旧1回目で確定。別タスクの過去の Merge も同じ周期で確定。                                |
| 長い障害                       | 通常3回、復旧3回の後は GET 0件。テスト時計を約7日後まで進めても再開しなかった。                                  |
| 新しい要求と旧 Intent の再配信 | 2世代目は `awaiting-verification`。旧確定を引き継がず、別 MR の `7872343a…` が確認されてから `merge-confirmed`。 |
| 検証側の予算                   | 同一試行枠の再予約と3回目の試行を CLI が拒否。                                                                   |

## B — タスクの現在状態

- 検証主体が `taskId` と正整数の `generation` に GitLab instance・project・MR・policy を登録する。同一 MR は1つのタスク世代にだけ紐づく。新しい要求は新しい MR を使う。同一プロジェクトの候補 head を他タスクや世代に付け替える証拠も拒否する。[記録と入力の境界](../watcher/src/persistence/gitlab-journal.ts)
- 最大の世代、その中の最大の実装試行を選ぶ。選んだ試行に紐づく確認だけが `merge-confirmed` を導出する。遅れて届く旧世代の記録、Linear の `Done`、別の Intent の確認から現在の要求を完了させる経路はない。[状態導出](../watcher/src/domain/gitlab-task-state.ts)
- 実装試行枠は1世代につき2つ。検証主体は専用ディレクトリに排他的に試行枠を予約し、その試行の Merge Intent も1つに制限する。Watcher も受け入れ時に枠と証拠の再利用を拒否する。検証主体の予約と Watcher の読み取り予算は別々に記録する。この上限が強制するのは検証・マージへ入る枠で、Symphony が起動する実装プロセス全体の予算管理は今回の対象外。[検証主体](../scripts/gitlab-trust-boundary/lab.mjs)

## C — Linear との信頼境界

Symphony の `linear_graphql` は付与された資格情報で GraphQL を転送し、プロンプトから `issueUpdate` を呼べる。Slack の手動状態選択と Watcher の更新・再キューも Linear の状態を変更する。Symphony の停止や再配信には引き続き Linear の状態が影響する。[Linear ツール](../symphony_template/elixir/lib/symphony_elixir/linear/agent_tool.ex)・[Slack 手動操作](../watcher/src/slack/status-actions.ts)・[Watcher の Linear 更新](../watcher/src/integrations/linear/status.ts)・[Symphony の実行状態](../symphony_template/elixir/lib/symphony_elixir/orchestrator.ex)

Linear の公開仕様から、API キーの Read、Create and update issues、チーム単位の制限を確認した。特定 workflow state への遷移だけを拒否する権限は、調査した公開仕様では確認できなかった。従って実験対象では SQLite の導出状態を正本とする。登録済みタスクの Linear・Slack 由来の状態遷移では、任意コードを実行できる既存 status hook を保留解除し、抑止記録を保存する。リポジトリ外の Linear Automation や本番のデプロイ構成は未検証。[Linear API 権限](https://linear.app/docs/api-and-webhooks)・[Linear のロール](https://linear.app/docs/members-roles)・[Watcher のフック境界](../watcher/src/watcher/status-hooks.ts)

隔離チーム用のオプションでは、現在世代が `merge-confirmed` の場合だけ、Linear に `started` 型の中間ステータス `GitLab Merged` を反映する。照合開始前の状態や `completed`・`canceled` のチケットには書き込まない。応答を失った場合は次の起動で対象の現在状態を先に読み、反映済みなら再送せずローカルに同期記録を保存する。実 Linear の隔離チームと用途を限定した資格情報は利用できなかったため、今回の C の実行証拠は Linear 応答のモデルと実 SQLite によるもの。個別権限、既存オートメーション、本番デプロイ到達時の `Done` は実証範囲外。[同期処理](../watcher/src/watcher/gitlab-linear-mirror.ts)・[実行テスト](../watcher/src/watcher/gitlab-reconciliation.test.ts)

## 再現

Experiment 03 と同じ隔離プロジェクト・受信ディレクトリを使う。信頼された発行元が、検証前に次の形式で `requirement.json` を inbox に原子的に配置する。既存タスク ID と MR IID を実験の値に置き換える。

```json
{
  "kind": "requirement",
  "instance": "http://127.0.0.1:8929",
  "projectId": 1,
  "mrIid": 7,
  "target": "main",
  "policyVersion": "calculator-fast-forward-v1",
  "taskId": "lab:LAB-7",
  "generation": 1
}
```

```sh
LAB_WATCHER_REQUIREMENT=requirement.json LAB_IMPLEMENTATION_ATTEMPT=1 \
  node scripts/gitlab-trust-boundary/lab.mjs verifier verify 7
node scripts/gitlab-trust-boundary/lab.mjs verifier merge "$VERIFICATION_ID"
node watcher/scripts/reconcile-gitlab.ts /absolute/path/to/watcher.db lab:LAB-7
node --conditions=test --test watcher/src/watcher/gitlab-reconciliation.test.ts
```

Linear のモデルは最後のコマンドに含まれる。実 Linear を試す場合は、デプロイ自動化のない隔離チームだけに `WATCHER_GITLAB_LINEAR_MIRROR_TEAM` と `WATCHER_GITLAB_LINEAR_MIRROR_TOKEN` を設定し、チームに `started` 型の `GitLab Merged` を置く。資格情報を実装主体に渡さず、ワークスペースの本番用資格情報は流用しない。

## 設計判断と残りの不確実性

復旧イベントのために新しい配信経路を立てる案は採用しなかった。時刻を保存した少数回の追加読み取りで、一時障害・再起動・重複からの復旧を確認できた。長期障害時の無制限ポーリング、最後に届いた Intent を現在とみなす方式、Linear の状態から完了やデプロイを判断する方式も採用しなかった。次に優先するのは、隔離 Linear での資格情報と状態同期の実地試験、および復旧窓を過ぎた後に外部から確かな情報を得た場合だけ再照合する経路。アプリ外の自動化と、同期時の Linear 側の並行更新に対する原子的な保証は未検証。

## 回帰検証

Linux、Node 24.22.1、pnpm 11.25.0 で既存334件に新規6件を加えた340件が全件成功。Experiment 01〜02 の14件、固定 lockfile のインストール、型チェック、lint、knip も成功した。全体のフォーマット検査には従来からの `docs/verification-prototype.md` と `docs/vm-setup-runbook.md` の差分だけが残った。
