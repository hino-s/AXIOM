# Experiment 07 — 既存ワークフローへの統合

Experiment 05 は Symphony と永続化した予約の接続、06 は通常の Codex 認証経路、06B は実リポジトリ由来の候補と GitLab Merge を確認した。06B は実 App Server を直接呼び出し、制御側が候補を登録した。今回の変更は、既存 Symphony の起動前フックと Watcher の定期処理を接続する。[05](autonomous-development-loop.md) · [06](codex-execution-environment.md) · [06B](codex-production-like-integration.md) · [06B の実行証拠](codex-production-like-integration-evidence.json)

## 接続した処理

| 接続点                | 挙動                                                                                                                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Symphony `before_run` | 既存 Watcher DB の `task_events` で世代・試行枠を SQLite の即時トランザクションで消費する。最初の起動には登録済みの要求、次の起動には現世代の不合格 Evidence と再キュー予約が必要。同じ枠は再起動後も使えない                |
| Watcher の定期処理    | 既存の証拠取り込みと Linear 同期を使う。設定されたチームの検証待ちチケットに限り、失敗した SHA、期待値、観測値、再現コマンドを既存 Workpad の返信として届ける。配送を確認してから再キューを予約し、Linear を再試行状態にする |
| GitLab Gate           | 隔離プロジェクト用ゲートの `binding` でタスク、世代、試行、読み取り専用 DB を指定する。検証前と Merge 送信前に現行の起動枠を照合する。ファイルハッシュ、head、base、保護ブランチは既存ゲートで照合する                       |
| 完了判定              | 従来どおり SQLite の `merge-confirmed` を使う。Linear の完了状態は表示とスケジュールに影響する。GitLab 反映の証拠や後続フックの許可には使わない                                                                              |

GitHub の既存再キューはレビュー判定と Slack 通知に結び付いている。GitLab では既存の Linear 読み取り、状態変更、冪等な Workpad 返信と SQLite を利用した。プロジェクト固有の受け入れケースは Watcher に移していない。Windows の WORKFLOW 診断には 06B で観測した修正を適用し、POSIX と Windows の両形式をテストした。

## 隔離インスタンスの接続

既存の `pnpm start:symphonies` と個別の `WORKFLOW.md` を使う。隔離チームで、以下の例では `Verifying` を Symphony の active/terminal states の外に置き、`Rework` を active states に含める。候補の Git push が済んだときは `Verifying` に移し、再開時は Workpad の検証返信を読む。認証済み実行アカウントで `codex app-server` を使い、`approval_policy: never` を設定する。

```yaml
hooks:
  before_run: |
    node /trusted/orchestrators/watcher/scripts/reserve-gitlab-launch.ts /trusted/state/watcher.db isolated
```

第2引数は Watcher のサービス名。フックはチケット Workspace のベース名を Linear の識別子として使う。先に同じ Watcher DB にタスクを作成し、信頼された発行主体がタスク、世代、プロジェクト、MR、ポリシーの紐づけを登録する。起動予約後にプロセスが停止しても、自動で枠を返さない。これにより障害後の重複起動を防ぐ。

```sh
export WATCHER_GITLAB_LINEAR_VERIFY_STATUS=Verifying
export WATCHER_GITLAB_LINEAR_RETRY_STATUS=Rework
```

既存の `WATCHER_GITLAB_LINEAR_MIRROR_TEAM` と専用トークンも必要。ゲートに渡す `binding` は `taskId`、`generation`、`attempt`、`watcherDb` を持つ。検証器のレポートは信頼側で生成し、候補 Workspace から分離する。フック、Workflow 設定、SQLite ファイルと WAL、Inbox、検証器、Merge 用資格情報を候補プロセスから保護する。フックを通らない形で App Server を開始できる権限は実装側に与えない。

同一世代では同じ MR を使い、検証器はその候補 SHA を引数に取る。`codex-workflow-v1` は実験用のワークフロー診断だけを検証する。検証ホストのネットワークや Docker が使えない場合は候補の不合格 Evidence を発行しない。プロジェクトの候補コードを起動前の clone フックで実行しない。

この接続は、隔離された Linear と GitLab のチケット・MR 紐づけ、候補到着時に独立検証を起動する既存ジョブ、適切な OS 権限を前提とする。MR の作成とバインド、ジョブ起動、Symphony によるチケット取り込みを結んだ実走は今回確認できていない。

## 実行証拠

Linux のテスト経路で実 SQLite と起動前フックの別プロセスを使用した。Linear 応答はテストで制御した。同じタスクに同時に起動要求を送ると1件だけが予約に成功した。失敗 Evidence の到着だけでは次の起動は許可されなかった。Workpad の配送後に再キューし、状態変更後に応答を失う故障を注入した。Watcher を再起動すると同じ状態変更は再送されず、次の枠も同時要求の1件だけに渡った。予算切れになったタスクは起動できず、別タスクは起動枠を取得した。

Local PC の認証済み Windows Codex と、Symphony を起動できる認証済み Linux ワーカーを一つの通常経路として接続できていない。隔離 Linear の実チケット、実 Symphony からの実装、pstack を使った今回の実装ターン、実 GitLab の自動 Merge は未実施。06B のデータは pstack の統制比較に使っていない。次に解消する不確実性は、認証済みワーカー上での通常起動と、独立検証イベントを現行の起動枠と紐づける運用である。

Windows の認証済み App Server では、既定設定の `gpt-5.3-codex` が `modelNotFound` となり、実行時のモデル一覧にあった `gpt-6.2-sol` で固定応答のターンが通った。このターンでは pstack は検出のみ。独立 Linux 検証には 06B の Git bundle を使い、自然発生した Windows 診断の不具合を再現した。検証結果は基準の `[true, false]` から修正候補の `[true, true]` に変わった。Linux の Watcher 342件、実験16件、型チェック、Lint、Knip が通過した。

Symphony 本体の既存 ExUnit では、Memory Tracker による再試行対象の再確認と、テスト用 SSH 経路の Workspace フックの2件が成功した。Windows の関連テストでは、既存のパス解決テストが POSIX の文字列表現を固定していたため、その期待値を実行 OS のパス形式に合わせた。Traversal を拒否する条件と、両形式で診断結果が一致する条件は引き続き検証した。

```sh
pnpm install --frozen-lockfile
pnpm --filter orchestrator-slack-watcher exec node --conditions=test --test \
  src/watcher/gitlab-reconciliation.test.ts src/symphonies/workflow.test.ts
node --test scripts/gitlab-trust-boundary/*.test.mjs scripts/verification-prototype/*.test.mjs
```

[機械可読な証拠](native-workflow-integration-evidence.json)
