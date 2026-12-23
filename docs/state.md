# 現在の作業状態（引き継ぎ）

新しいセッションは、次の順で作業を再開する。この文書の記述は索引であり、完了の判断は書かれた証拠（コミット、journal のイベント、証拠ファイル）で確かめる。

1. [ミッションと行動規範](mission.md) を読む。
2. `node scripts/axiom-status.mjs` で実際の状態を確かめる（サービス、Symphony の実行中タスク、境界ゲート、journal 不変条件、指標）。「問題」が出たら、それを先に片付ける。
3. 下の「次の作業」の先頭から再開する。
4. 節目ごと（コミット、実験の開始と終了、レビュー結果）にこの文書を更新し、MR で main に入れる。

Hermes の運用メモ（`~/.config/axiom/worklog/`）と skill（`axiom-platform-ops`）は補助であり、正本はこの文書とリポジトリである。

## 環境（2026-12-23 時点）

| 対象               | 場所                                                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| リポジトリ         | `~/axiom`（共有 GitLab `http://192.168.0.24/hino-s/axiom`、main は MR 経由のみ）。現在の main は `0aba570`（AXL-49 の統合、MR !35）。`~/axiom` は動作中の検証器なので、レビュー済みの main だけを置く。開発は worktree `~/axiom-dev`              |
| lab GitLab         | `http://127.0.0.1:8929`。project 1 `root/trust-boundary-lab-axl-07b`、project 2 `root/trust-boundary-lab-axiom`（AXIOM のコピー、main は `03d1e0c` に同期した後、AXL-49 のマージで `3ed3485`）。どちらも main は保護、マージは Evidence Gate のみ |
| Symphony           | `axiom-lab`（ポート 4105、project 1、ラベル `axiom:run`）と `axiom-self`（4106、project 2、`axiom:run`＋`axiom:self`）。結び付けは `~/.config/axiom/services/<instance>.env`                                                                      |
| Linear             | チーム AXL。実行対象は `axiom:run` 付きのチケットだけ。自己改善チケットは Linear のプロジェクト `c50ba1512fa5` に入れないとディスパッチされない                                                                                                   |
| サービス           | user unit `axiom-watcher`、`axiom-symphonies`、`axiom-gitlab`、`axiom-boundary-gate.timer`、`axiom-auto-deploy.timer`（Watcher と Symphony は自動起動しない。VM 再起動後は Watcher → Symphony の順に起動）                                        |
| 設定・秘密情報     | `~/.config/axiom/`（`lab.env`、`secrets/*.token`、`policies/`、`evidence/`）。候補コードからは読めない                                                                                                                                            |
| 共有 GitLab の操作 | `node ~/.config/axiom/shared-gl.mjs`（トークンはファイルから読む）                                                                                                                                                                                |
| ダッシュボード     | http://192.168.200.48:8090/（[Experiment 11](experiment-11-dashboard-vm.md)。`axiom-dashboard-vm.service`、描画は `axiom-dashboard-vm-render.timer`）                                                                                             |
| 公開先             | OKD（`ssh -i ~/.ssh/id_ed25519_okd kenjiro@192.168.200.162`、namespace `hino-s-apps` のみ使用。既存アプリ `agenba` などには触らない）                                                                                                             |

## 完了した作業

- Experiment 07B（12項目）と Experiment 08（5故障）を完了し、共有 GitLab main に統合した（MR !2、merge commit `b963728`）。
- 2026-12-22: ミッション・行動規範・完了判定（[mission.md](mission.md)）、信頼境界の実装一覧（[trust-model.md](trust-model.md)）、[ロードマップ](roadmap.md)、[設計判断](decisions.md)、この引き継ぎ文書を追加した。指標の算出（`scripts/metrics/journal-metrics.mjs`）と状態確認（`scripts/axiom-status.mjs`）を追加した。
- 2026-12-23: Experiment 09・11 完了。Experiment 10（自己改善）は Prototype 1〜4、保護された回帰テストと期待結果名、F4 の記録まで完了。
- 2026-12-23: 検証器の整形検査（F8 の対策、`runner.formatCheck`、MR !25 → `0634afe`）。自己改善チケット AXL-41〜48 の 8 件を `axiom-self` が実装し、8 件とも初回の検証で合格して lab project 2 でマージされ、独立レビューと隔離環境の全検査の後に共有 main へ統合した（MR !26〜!33）。AXL-48 の統合で見つかった不安定なテストを修正した（`823cc7e`、MR !34 → `03d1e0c`）。AXL-49 も初回合格で lab でマージされ、共有 main に統合された（MR !35 → `0aba570`）。詳細は [AXL-40〜49 の記録](experiment-10-self-improvement.md#自己改善チケットの連続実行-axl-40492026-12-23)。

## 確認した事実

- 指標（全期間、journal id ≤ 843、`journal-metrics.mjs`。AXL-40 の記録を含むこのブランチの `human-interventions.jsonl` を `--interventions` で指定して計算）: GitLab 管理タスク 37、confirmed マージ 32（0.865）、うち自律完了 26（自律完了率 0.703）。自律から除いた6件は、手動で起動枠を解放した AXL-2・AXL-3（07B の電源断復旧）、再起動後に Hermes がサービスを起動した AXL-30、実行中に Hermes が受け入れテストを直した AXL-36・AXL-38（Experiment 11 の F6）、共有 main への統合に Hermes の整形コミットが必要だった AXL-40（下記）。なお AXL-19 は境界ゲートが未証明のままマージされた実行で、指標の定義上は自律完了に入るが、mission の完了判定は満たさない。検証失敗からの自律復旧は 1件中1件（AXL-15）。AXL-2・AXL-32・AXL-36 の不合格は誤判定（`falseVerdictTasks`。AXL-2 は検証器の不具合、AXL-32・AXL-36 は受け入れテストの誤り）として集計から除いた。検証 36、リトライ 4、起動 49、起動枠の解放は自動 5（AXL-26/28/30 と、保留中の AXL-50 で 2 回。いずれも `superseded`）・手動 3（AXL-2/3）、リードタイム中央値 5.5 分・p90 8.3 分、ゲートが観測したマージのうち合格判定のない head は 0 件。記録した人間の介入 10 件（待ち時間は未記録）、運用エージェント（Hermes）の操作 6 件（6 件目は AXL-50 の保留、下記）。マージに達していないのは AXL-1（07B で引き継ぎが消えて Canceled）、AXL-18・24・25（Experiment 08 で隔離）と、保留中の AXL-50 の5件。Experiment 09 の AXL-31〜33 は3件とも自律マージ（[記録](experiment-09-real-project.md#指標experiment-09-の範囲)）。
- 2026-12-23 18:20 JST 以降（`--since 2026-12-23T18:20:00+09:00`、journal id ≤ 843。保留中の AXL-50 を含む）: GitLab 管理タスク 10、confirmed マージ 9（AXL-41〜49）、自律完了 9、検証の不合格 0、リトライ 0、起動枠の自動解放 2（AXL-50）、人間の介入 0、運用エージェントの操作 1（AXL-50 の保留）、リードタイム中央値 5.8 分・p90 6.7 分。AXL-41〜49 は9件とも初回合格で、起票後に人も Hermes も受け入れテストやチケットに手を入れていない（AXL-49 は lab マージの後、MR !35 → `0aba570` で共有 main に統合済み）。不合格がないので、自律復旧の証拠にはならない。
- AXL-40 は lab で初回合格・マージされたが、候補が未整形だったため、共有 main への統合には Hermes の整形だけのコミット `4c12f14` が必要だった（MR !24）。この修正を `human-interventions.jsonl` に Hermes の操作（`kind: "integration-fixup"`）として記録したので、AXL-40 は自律完了に数えない。
- AXL-46 は欠陥を持ち込んだ（引数付きの `status` 返信が Workpad にコピーされる）。検証・独立レビュー・全検査を通っており、レビューを通った欠陥として記録した。AXL-48 で修正済み。
- AXL-50 は Codex の利用上限に達した（23:20 JST、rollout に `usage_limit_exceeded`、「try again at Dec 24th, 2026 2:19 AM」）。Codex が動いたのは 1〜3 回目だけで（Symphony のログで `Reached agent.max_turns` 3 回）、1 回目の後半と 2・3 回目のターンは上限で即座に失敗した。起動枠の自動解放は [generation, attempt] ごとに 2 回まで（`maxAutomaticLaunchRecoveries`）で、journal id 834・839 で使い切ったため、4 回目のディスパッチ（23:20:56）は `before_run` で止まり、Codex は起動しなかった。空費は既存の起動枠の上限で 3 回 × 8 ターンに抑えられたが、`usage_limit_exceeded` が分類されないため、チケットは手動でしか解けない状態で止まった。Hermes は 23:22 に `experiments/10/hold-ticket.mjs` で `axiom:run` を外して以後のディスパッチを止めた（Symphony のログで 23:22:47 に対象外）。ラベルを戻すだけでは再開しないので、ラベルを戻すスクリプトは廃止し（`release-after-limit.sh.retired`）、02:25 JST に Hermes を起こすだけの `experiments/10/wake-after-limit.sh` に替えた。この保留は Hermes の操作として `human-interventions.jsonl` に記録したので（`kind: "hold"`）、AXL-50 は自律完了に数えない。
- 運用通知は実環境で発火している（journal の `ops_alert` は Slack が受け付けた後に記録される）: `merged`、`verification-failed`、`verification-not-concluding`、`stalled`、`launch-slot-recovered`、`host-restarted`。境界ゲート失敗の通知は、ゲートが失敗していないため未発火。

## 自己改善の運用（2026-12-23 から）

Hermes は会話のターンの中でしか動かないため、次を置いた（いずれも `~/.config/axiom/` のリポジトリ外のスクリプト）。systemd で動くのは Watcher の再起動タイマーだけで、ループ（統合と次の起票）を進めるのは Hermes のセッションである。セッションが終わるか、起きたターンで pulse を起動し直し忘れると、人が話しかけるまで進まない。AXL-42〜49 は実際に催促なしで進んだ（作業記録の 21:19〜23:11）。

- `pulse.mjs --idle-min 15` を Hermes のセッションのバックグラウンドジョブとして常に動かす（systemd のユニットではない）。lab のマージ確認、検証の不合格、運用通知、両インスタンスの空き、タイムアウトで終了し、その終了通知で Hermes を起こす。起きたターンでは最初に手で pulse を起動し直す（pulse は起動時より後のイベントしか報告しない）。
- `axiom-auto-deploy.timer`（systemd の user timer、2 分ごと）→ `auto-deploy-watcher.sh`: `~/axiom` に追跡ファイルの未コミットの変更があれば何もせず終了する（汚れたチェックアウトは以後の再起動を黙って止める）。HEAD を `~/.config/axiom/state/watcher-deployed.sha`（このスクリプトが最後に再起動した SHA。初回は HEAD を書くだけで、手での再起動では更新されない）と比べ、差分が `watcher/` に触れていて両インスタンスの `running`・`retrying` が空のときだけ Watcher を再起動する（記録 `worklog/auto-deploy.log`）。`~/axiom` にレビュー済みの main だけが入ることはスクリプトでは確かめず、Hermes の手順（`integrate-lab.mjs` の早送り）で守っている。
- lab マージ後の流れ: `experiments/10/watch-self.mjs <ID> --timeout-min 0` で試行と判定を読む（`--timeout-min 0` では最後に `TIMEOUT` の行が出るが意味はない。マージは `gitlab_merge_observed` の `confirmed` イベントで確かめる）→ `experiments/10/fetch-lab-main.mjs` → マージ結果のツリーの確認 → `experiments/10/sandbox-suite.sh <labSha>` と独立の静的レビューを並行 → 両方合格なら `node experiments/10/integrate-lab.mjs integrate/<id> <labSha>`（SHA 指定の MR、ツリーの確認。両インスタンスが空で `~/axiom` に追跡ファイルの未コミットの変更がないときだけ `~/axiom` を早送りし、そうでなければ見送る）。
- 次のチケットの準備: 設計（仕様、受け入れテスト 8 件、参照実装）→ チケットの文面だけを見る別実装 → `bash experiments/10/prefile-check.sh <ID> <ticketDir>`（本物の検証器での結果を表示するだけで、起票はしない）→ 参照 8/8・別実装 8/8・変更前の main 0/8 のときだけ、Hermes が手で `prepare-self.mjs create` を実行して起票する。
- 統合の全検査が、候補が触れていない保護テストで失敗したら: ログを残し、候補で 2 回・main で 1 回再実行する。すべて合格なら揺れとして統合し、テストを直して MR で入れ、`experiments/10/sync-lab-main.mjs` で lab project 2 の main も同期する。

## 次の作業

1. AXL-50（ステータスカードの最初の 1 枚で、見出しの「In Progress → In Progress」をやめて状態名だけにし、空の Timeline に記録開始の時刻と状態を出す、`ticket12`）は、Codex の利用上限のため保留中（上記）。起動枠の自動解放の上限を使い切っているので、`axiom:run` を戻すだけでは `before_run` が拒み続けて再開しない。02:25 JST に `experiments/10/wake-after-limit.sh` が Hermes を起こす（何も変えない）。そのとき Hermes は次のどちらかを選び、選んだ時点で記録する。(a) `watcher/scripts/recover-gitlab-launch.ts` で起動枠を手動で解放する（Symphony を止めてワークスペースにプロセスがない状態か再起動後が必要。手動の起動枠解放として数えられ、Hermes の記録も加える）。(b) 同じ仕様を新しいチケットとして起票し直す。`wake-after-limit.sh` は systemd ではなく Hermes の gateway の子プロセスなので、セッションが終われば何も Hermes を起こさず、ユーザーのターンが必要になる。保留中は `pulse.mjs` も止めている。直前の AXL-49 は 23:07 に初回合格で lab でマージされ（`3ed3485`、journal id 821）、独立の静的レビューと隔離環境の全検査（Watcher 479、scripts 95）に合格した後、23:08 に共有 main に統合された（MR !35 → `0aba570`）。Watcher は 23:09:58 に自動で再起動した（`worklog/auto-deploy.log`）。
2. Codex の利用上限（`usage_limit_exceeded`）を分類し、解除時刻まで再ディスパッチを止める仕組みを、保護された側（Symphony または Watcher）に入れる。今はどちらもこのエラーを分類しないので、上限後のターンが空費され、起動枠の自動解放の上限を使い切るとチケットは手動でしか解けない状態で止まる。保護されたコードなので AXIOM のチケットにはせず、Hermes が開発・レビュー・MR で入れる（例: 解除時刻まで止めて運用通知を出し、起動枠の上限を空費しない）。
3. 自己改善で、検証不合格からの自律復旧と、同じプロジェクト内の並行実行（rebase 経路）をまだ確かめていない（AXL-41〜49 は不合格がなかった）。方法: 自律復旧は、最初の実装が見落としやすい境界条件を仕様に明記したチケットで、受け入れテストも条件も弱めずに1回目の不合格と再実装を待つ。rebase 経路は、同じファイルに触れる `axiom-self` のチケットを2件同時に起票し、後からマージされる方が自動 rebase と再検証を通るかを見る。
4. 整形検査の強化（F8 の再レビューの非ブロッキング指摘）: `oxfmt` の異常終了（segfault）が「使用不能」になり無制限に再ディスパッチされる、読めないファイルが名前で挙がらない、変更可能なパスに JS/TS 以外があると毎回「使用不能」になる。
5. 運用スクリプトの手直し: `fetch-lab-main.mjs` がマージ用トークンで読んでいる（読み取り専用トークンに替える）。`axiom-auto-deploy.timer` の結果を `axiom-status.mjs` に出す。
6. 境界ゲートの WORKFLOW 順序への依存をなくす。
7. 根本的な対策（判定を候補と別のプロセスで行う F4 の対策、Slack 表示などの権限分離）は未着手。現状は統合前の独立レビューが唯一の統制。

## 既知の制約

- lab project 1・2 の project access token と lab の root PAT は 2027-01-15 に失効する。更新は認証の変更なので、運用者に確認してから行う。
- タスクのスレッドへの返信は Linear の Workpad にコピーされ、実装エージェントはそれを読む。したがって、タスクのスレッドに書き込める人は誰でもエージェントに指示できる（AXL-49 のレビューの指摘。以前からの性質で、AXL-49 は変えていない）。
- 自動で進むのは Watcher の再起動（systemd のタイマー）だけである。統合と次の起票は Hermes のセッションのバックグラウンドジョブ `pulse.mjs` に頼っており、セッションが終わるか起動し直し忘れると、人が話しかけるまで止まる。`~/axiom` に追跡ファイルの未コミットの変更があると、Watcher の自動再起動は黙って止まり、`integrate-lab.mjs` は早送りを見送る（`ff deferred` と表示するだけ）。
- Codex の利用上限（`usage_limit_exceeded`）を Symphony も Watcher も分類しない。上限後のターンは空費され（AXL-50 では 3 回 × 8 ターン。それ以上は起動枠の自動解放の上限 2 回が止めた）、上限を使い切ったチケットは `before_run` で止まり、手動の起動枠解放か起票し直しでしか再開できない（次の作業 1・2）。
- 整形検査と運用スクリプトの限界は上の「次の作業」4・5 のとおり。F4（同じプロセスでの判定は意図的な偽装に頑健ではない）は [Experiment 10](experiment-10-self-improvement.md#f4-候補と同じプロセスでの判定は意図的な偽装に対して頑健ではない2026-12-23) を参照。

## 未解決の課題

[ロードマップの未解決の課題](roadmap.md#未解決の課題) を参照。
