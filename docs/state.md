# 現在の作業状態（引き継ぎ）

新しいセッションは、次の順で作業を再開する。この文書の記述は索引であり、完了の判断は書かれた証拠（コミット、journal のイベント、証拠ファイル）で確かめる。

1. [ミッションと行動規範](mission.md) を読む。
2. `node scripts/axiom-status.mjs` で実際の状態を確かめる（サービス、Symphony の実行中タスク、境界ゲート、journal 不変条件、指標）。「問題」が出たら、それを先に片付ける。
3. 下の「次の作業」の先頭から再開する。
4. 節目ごと（コミット、実験の開始と終了、レビュー結果）にこの文書を更新し、MR で main に入れる。

Hermes の運用メモ（`~/.config/axiom/worklog/`）と skill（`axiom-platform-ops`）は補助であり、正本はこの文書とリポジトリである。

## 環境（2026-12-24 時点）

| 対象               | 場所                                                                                                                                                                                                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| リポジトリ         | `~/axiom`（共有 GitLab `http://192.168.0.24/hino-s/axiom`、main は MR 経由のみ）。現在の main は `3fa91ab`（AXL-59 の統合、MR !45）。`~/axiom` は動作中の検証器なので、レビュー済みの main だけを置き、MR のマージの直後に必ず早送りする。開発は worktree `~/axiom-dev`（`~/axiom` と参照を共有）、文書は worktree `~/axiom-docs` |
| lab GitLab         | `http://127.0.0.1:8929`。project 1 `root/trust-boundary-lab-axl-07b`、project 2 `root/trust-boundary-lab-axiom`（AXIOM のコピー、main は共有 main の `c504260` に同期した後、AXL-55〜59 のマージで `c52978d`。ツリーは共有 main `3fa91ab` と同じ）。どちらも main は保護、マージは Evidence Gate のみ                             |
| Symphony           | `axiom-lab`（ポート 4105、project 1、ラベル `axiom:run`）と `axiom-self`（4106、project 2、`axiom:run`＋`axiom:self`）。結び付けは `~/.config/axiom/services/<instance>.env`                                                                                                                                                      |
| Linear             | チーム AXL。実行対象は `axiom:run` 付きのチケットだけ。自己改善チケットは Linear のプロジェクト `c50ba1512fa5` に入れないとディスパッチされない。ワークスペースは無料プランで課題数に上限がある（2026-12-24 に完了・取り消し済みの 204 件をアーカイブ。一覧 `~/.config/axiom/worklog/linear-archived.jsonl`）                     |
| サービス           | user unit `axiom-watcher`、`axiom-symphonies`、`axiom-gitlab`、`axiom-boundary-gate.timer`、`axiom-auto-deploy.timer`（Watcher と Symphony は自動起動しない。VM 再起動後は Watcher → Symphony の順に起動）                                                                                                                        |
| 設定・秘密情報     | `~/.config/axiom/`（`lab.env`、`secrets/*.token`、`policies/`、`evidence/`）。候補コードからは読めない                                                                                                                                                                                                                            |
| 共有 GitLab の操作 | `node ~/.config/axiom/shared-gl.mjs`（トークンはファイルから読む）                                                                                                                                                                                                                                                                |
| ダッシュボード     | http://192.168.200.48:8090/（[Experiment 11](experiment-11-dashboard-vm.md)。`axiom-dashboard-vm.service`、描画は `axiom-dashboard-vm-render.timer`）                                                                                                                                                                             |
| 公開先             | OKD（`ssh -i ~/.ssh/id_ed25519_okd kenjiro@192.168.200.162`、namespace `hino-s-apps` のみ使用。既存アプリ `agenba` などには触らない）                                                                                                                                                                                             |

## 完了した作業

- Experiment 07B（12項目）と Experiment 08（5故障）を完了し、共有 GitLab main に統合した（MR !2、merge commit `b963728`）。
- 2026-12-22: ミッション・行動規範・完了判定（[mission.md](mission.md)）、信頼境界の実装一覧（[trust-model.md](trust-model.md)）、[ロードマップ](roadmap.md)、[設計判断](decisions.md)、この引き継ぎ文書を追加した。指標の算出（`scripts/metrics/journal-metrics.mjs`）と状態確認（`scripts/axiom-status.mjs`）を追加した。
- 2026-12-23: Experiment 09・11 完了。Experiment 10（自己改善）は Prototype 1〜4、保護された回帰テストと期待結果名、F4 の記録まで完了。
- 2026-12-23: 検証器の整形検査（F8 の対策、`runner.formatCheck`、MR !25 → `0634afe`）。自己改善チケット AXL-41〜48 の 8 件を `axiom-self` が実装し、8 件とも初回の検証で合格して lab project 2 でマージされ、独立レビューと隔離環境の全検査の後に共有 main へ統合した（MR !26〜!33）。AXL-48 の統合で見つかった不安定なテストを修正した（`823cc7e`、MR !34 → `03d1e0c`）。AXL-49 も初回合格で lab でマージされ、共有 main に統合された（MR !35 → `0aba570`）。詳細は [AXL-40〜49 の記録](experiment-10-self-improvement.md#自己改善チケットの連続実行-axl-40492026-12-23)。
- 2026-12-24: AXL-50 の仕様を AXL-52 として起票し直し、初回合格（MR !37）。AXL-51 は自律リトライまで進んだが、検証器の欠陥 F9 の偽の不合格でリトライの上限を使い切り、AXL-53 として起票し直して初回合格（MR !38）。F9 を修正した（`runner.regressionNamesBase`、MR !39 → `d1dbf4d`）。AXL-54〜59 の 6 件は初回合格で lab でマージされ、独立レビューと隔離環境の全検査の後に共有 main へ統合した（MR !40〜!45、main `3fa91ab`）。詳細は [AXL-51〜59 と F9 の記録](experiment-10-self-improvement.md#自己改善チケットの続き-axl-5159-と-f92026-12-24)。

## 確認した事実

- 指標（全期間、journal id ≤ 1023、`journal-metrics.mjs`。このブランチの `human-interventions.jsonl` を `--interventions` で指定して計算。実行中の AXL-60 を含む）: GitLab 管理タスク 47、confirmed マージ 40（0.851）、うち自律完了 34（自律完了率 0.723）。自律から除いた6件は、手動で起動枠を解放した AXL-2・AXL-3（07B の電源断復旧）、再起動後に Hermes がサービスを起動した AXL-30、実行中に Hermes が受け入れテストを直した AXL-36・AXL-38（Experiment 11 の F6）、共有 main への統合に Hermes の整形コミットが必要だった AXL-40（下記）。なお AXL-19 は境界ゲートが未証明のままマージされた実行で、指標の定義上は自律完了に入るが、mission の完了判定は満たさない。検証失敗からの自律復旧は 1件中1件（AXL-15。復旧率 1.0 はこの 1 件だけの値）。AXL-2・AXL-32・AXL-36・AXL-51 の不合格は誤判定（`falseVerdictTasks`。AXL-2 と AXL-51 は検証器の不具合、AXL-32・AXL-36 は受け入れテストの誤り）として集計から除いた。集計はタスク単位なので、AXL-51 の 1 回目の正しい不合格（整形、journal id 858）も一緒に外れている（記録前の 0.5 は、F9 で終わった AXL-51 を未復旧に数えていた値）。検証 46、リトライ 5、起動 60、起動枠の解放は自動 5（AXL-26/28/30 と、保留した AXL-50 で 2 回。いずれも `superseded`）・手動 3（AXL-2/3）、リードタイム中央値 5.7 分・p90 8.8 分、ゲートが観測したマージのうち合格判定のない head は 0 件。記録した人間の介入 11 件（11 件目は Linear の古い課題のアーカイブの承認。待ち時間は未記録）、運用エージェント（Hermes）の操作 6 件（6 件目は AXL-50 の保留）。マージに達していないのは AXL-1（07B で引き継ぎが消えて Canceled）、AXL-18・24・25（Experiment 08 で隔離）、保留した AXL-50（AXL-52 として起票し直し）、F9 で終わった AXL-51（AXL-53 として起票し直し）の6件と、実行中の AXL-60。Experiment 09 の AXL-31〜33 は3件とも自律マージ（[記録](experiment-09-real-project.md#指標experiment-09-の範囲)）。
- 2026-12-23 18:20 JST 以降（`--since 2026-12-23T18:20:00+09:00`、journal id ≤ 1023。AXL-41〜60。AXL-60 は 09:44 に開始して実行中）: GitLab 管理タスク 20、confirmed マージ 17（0.85）、自律完了 17（0.85）、検証 19、検証の不合格があったタスク 0（AXL-51 は `falseVerdictTasks` として除外。ただし AXL-51 の 1 回目は整形の検査に本当に不合格だった（journal id 858）。集計はタスク単位なので、この正しい不合格も「検証の不合格があったタスク」から外れている）、復旧 0、リトライ 1（AXL-51）、起動 23、起動枠の解放は自動 2（AXL-50）・手動 0、人間の介入 1（Linear のアーカイブの承認）、運用エージェントの操作 1（AXL-50 の保留）、リードタイム中央値 5.8 分・p90 7.6 分。自律完了の 17 件（AXL-41〜49、AXL-52〜59）はどれも初回合格で、起票後に人も Hermes も受け入れテストやチケットに手を入れていない。不合格からの復旧がないので、自律復旧の証拠にはならない。
- AXL-51 は、自己改善チケットで検証の不合格からの自律リトライが実際に起きた最初の例である（1 回目は整形だけの正しい不合格、journal id 858。AXIOM が自分で 2 回目を起動）。2 回目の候補（`a330337`、AXL-52 のマージで進んだ lab main `47ceaf0` の上）は受け入れ 8/8・候補テスト・整形を満たしたが、ポリシーの回帰の期待結果名が起票時の `3ed3485` で凍結されていたため、AXL-52 が保護テストに足したテスト名が余分とされて不合格になった（id 888、169 件 vs 163 件。検証器の欠陥 **F9**、偽の不合格）。リトライの上限を使い切り（id 890）、未マージで終わった。`kind: "false-verdict"` で記録した。その間、AXL-52 の統合で `~/axiom-dev` の fetch が本番の `origin/main` を進め、`integrate-lab.mjs` が実行中を理由に早送りを見送っていたため、検証が終了コード 5 で 4 回拒否された（id 882〜886。F3 のガードは設計どおりで、誤りは Hermes の手順。以後は MR のマージ直後に必ず早送りする）。
- F9 の修正（MR !39 → `d1dbf4d`）: ポリシーが `runner.regressionNamesBase` を記録し、候補の親が違えば検証器が親のツリーで回帰を計測し直す（親の実行が全件合格したときだけ期待値になり、ゲートは報告の `regressionBase` がマージ先と一致し `regressionBasePassed === true` であることを要求する）。1 回目のセキュリティレビューは不合格（失敗した base の実行を期待値にでき `process.exit(0)` で抜けられた。時間の予算が約 910 秒で Watcher の 900 秒を超えることは、同じレビューが非ブロッキングの指摘として挙げた）。Hermes は両方を直させ（`744e486`）、2 回目は合格。ジョブの最悪の場合は 830 秒。base を記録した最初のポリシーは AXL-55。ただし AXL-55〜59 はどれも親がポリシーの base と同じで、再計測は本物のチケットではまだ一度も起きていない。
- AXL-40 は lab で初回合格・マージされたが、候補が未整形だったため、共有 main への統合には Hermes の整形だけのコミット `4c12f14` が必要だった（MR !24）。この修正を `human-interventions.jsonl` に Hermes の操作（`kind: "integration-fixup"`）として記録したので、AXL-40 は自律完了に数えない。
- AXL-46 は欠陥を持ち込んだ（引数付きの `status` 返信が Workpad にコピーされる）。検証・独立レビュー・全検査を通っており、レビューを通った欠陥として記録した。AXL-48 で修正済み。
- AXL-50 は Codex の利用上限に達した（23:20 JST、rollout に `usage_limit_exceeded`、「try again at Dec 24th, 2026 2:19 AM」）。Codex が動いたのは 1〜3 回目だけで（Symphony のログで `Reached agent.max_turns` 3 回）、1 回目の後半と 2・3 回目のターンは上限で即座に失敗した。起動枠の自動解放は [generation, attempt] ごとに 2 回まで（`maxAutomaticLaunchRecoveries`）で、journal id 834・839 で使い切ったため、4 回目のディスパッチ（23:20:56）は `before_run` で止まり、Codex は起動しなかった。空費は既存の起動枠の上限で 3 回 × 8 ターンに抑えられたが、`usage_limit_exceeded` が分類されないため、チケットは手動でしか解けない状態で止まった。Hermes は 23:22 に `experiments/10/hold-ticket.mjs` で `axiom:run` を外して以後のディスパッチを止めた（Symphony のログで 23:22:47 に対象外）。ラベルを戻すだけでは再開しないので、ラベルを戻すスクリプトは廃止し（`release-after-limit.sh.retired`）、02:25 JST に Hermes を起こすだけの `experiments/10/wake-after-limit.sh` に替えた。この保留は Hermes の操作として `human-interventions.jsonl` に記録したので（`kind: "hold"`）、AXL-50 は自律完了に数えない。12-24 02:25 に Hermes は同じ仕様を AXL-52 として起票し直した（手動の起動枠解放は Symphony の停止が要るため選ばなかった）。AXL-50 は未マージのまま残る。
- AXL-54 の起票が Linear の無料プランの課題数の上限（`USAGE_LIMIT_EXCEEDED`）で失敗し、ループは 03:08〜07:21 止まった。ユーザーの承認（「古い課題はアーカイブ」）で Hermes が完了・取り消し済みの 204 件をアーカイブした（元に戻せる。一覧 `~/.config/axiom/worklog/linear-archived.jsonl`、何も削除していない）。この承認は `kind: "approval"`（`tasks` なし）で記録し、人間の介入に 1 件として入る。
- 運用通知は実環境で発火している（journal の `ops_alert` は Slack が受け付けた後に記録される）: `merged`、`verification-failed`、`verification-not-concluding`、`stalled`、`launch-slot-recovered`、`host-restarted`。境界ゲート失敗の通知は、ゲートが失敗していないため未発火。

## 自己改善の運用（2026-12-23 から）

Hermes は会話のターンの中でしか動かないため、次を置いた（いずれも `~/.config/axiom/` のリポジトリ外のスクリプト）。systemd で動くのは Watcher の再起動タイマーだけで、ループ（統合と次の起票）を進めるのは Hermes のセッションである。セッションが終わるか、起きたターンで pulse を起動し直し忘れると、人が話しかけるまで進まない。AXL-42〜49 は実際に催促なしで進んだ（作業記録の 21:19〜23:11）。

- `pulse.mjs --idle-min 15` を Hermes のセッションのバックグラウンドジョブとして常に動かす（systemd のユニットではない）。lab のマージ確認、検証の不合格、運用通知、両インスタンスの空き、タイムアウトで終了し、その終了通知で Hermes を起こす。起きたターンでは最初に手で pulse を起動し直す（pulse は起動時より後のイベントしか報告しない）。
- `axiom-auto-deploy.timer`（systemd の user timer、2 分ごと）→ `auto-deploy-watcher.sh`: `~/axiom` に追跡ファイルの未コミットの変更があれば何もせず終了する（汚れたチェックアウトは以後の再起動を黙って止める）。HEAD を `~/.config/axiom/state/watcher-deployed.sha`（このスクリプトが最後に再起動した SHA。初回は HEAD を書くだけで、手での再起動では更新されない）と比べ、差分が `watcher/` に触れていて両インスタンスの `running`・`retrying` が空のときだけ Watcher を再起動する（記録 `worklog/auto-deploy.log`）。`~/axiom` にレビュー済みの main だけが入ることはスクリプトでは確かめず、Hermes の手順（`integrate-lab.mjs` の早送り）で守っている。
- lab マージ後の流れ: `experiments/10/watch-self.mjs <ID> --timeout-min 0` で試行と判定を読む（`--timeout-min 0` では最後に `TIMEOUT` の行が出るが意味はない。マージは `gitlab_merge_observed` の `confirmed` イベントで確かめる）→ `experiments/10/fetch-lab-main.mjs` → マージ結果のツリーの確認 → `experiments/10/sandbox-suite.sh <labSha>` と独立の静的レビューを並行 → 両方合格なら `node experiments/10/integrate-lab.mjs integrate/<id> <labSha>`（SHA 指定の MR。マージの前にマージ結果のツリーを検証済みのツリーと照合し、違えば止まる。マージ後の `tree match` は表示だけ。`~/axiom` に追跡ファイルの未コミットの変更がなければ、実行中のタスクがあっても直後に `~/axiom` を早送りする。変更があれば早送りせず終了コード 2）。Hermes 自身のレビュー済みブランチは `experiments/10/merge-reviewed.mjs <branch> <reviewedSha>`（同じ早送りの規則）。
- `integrate-lab.mjs` がマージ結果のツリーと検証済みの lab コミットのツリーの違いを許すのは、(a) 共有 main が変えて候補が触れていない `docs/` のファイルだけの差、(b) `--suite-verified-tree=<tree>` で渡した、隔離環境の全検査に合格したマージ結果そのもののツリー、の 2 つだけ（(b) は全検査をかけたツリーを Hermes が渡す手順に頼る）。共有 main に lab にない Hermes のコード（検証器の修正など）が入ったときは (b) で統合し、実行中のチケットがないうちに `experiments/10/lab-mrs.mjs`（開いた lab MR の一覧・`close`）で放棄した候補の MR を閉じてから `experiments/10/sync-lab-main.mjs <shared main sha>` で lab main を同期する。
- 次のチケットの準備: 設計（仕様、受け入れテスト 8 件、参照実装）→ チケットの文面だけを見る別実装 → `bash experiments/10/prefile-check.sh <ID> <ticketDir>`（本物の検証器での結果を表示するだけで、起票はしない。起票前の確認の親を `<ticketDir>/regression-names.base` に残し、`prepare-self.mjs policy` がそれを `runner.regressionNamesBase` に入れる）→ 参照 8/8・別実装 8/8・変更前の main 0/8 のときだけ、Hermes が手で `prepare-self.mjs create` を実行して起票する。起票の前に `~/.config/axiom/policies/<ID>.json` に `regressionNamesBase` があることを確かめる。
- Codex の利用上限でチケットが空転したら `experiments/10/hold-ticket.mjs <issue-uuid> hold` で止めて記録し（`kind: "hold"`）、解除時刻の後に起こすだけの `experiments/10/wake-after-limit.sh` を置く。Linear の `issueCreate` が `USAGE_LIMIT_EXCEEDED` なら、ループを止めてユーザーに判断を求める（アーカイブは `experiments/10/linear-archive.mjs` で、承認を得てから）。
- 統合の全検査が、候補が触れていない保護テストで失敗したら: ログを残し、候補で 2 回・main で 1 回再実行する。すべて合格なら揺れとして統合し、テストを直して MR で入れ、`experiments/10/sync-lab-main.mjs` で lab project 2 の main も同期する。

## 次の作業

1. 自己改善のループを続ける。AXL-59 は 09:24 に初回合格で lab でマージされ（`c52978d`、journal id 1012）、独立の静的レビューと隔離環境の全検査（Watcher 563、scripts 110）に合格した後、共有 main に統合された（MR !45 → `3fa91ab`）。次のチケット AXL-60（ステータスカードの更新失敗の通知、`experiments/10/ticket20`）は起票済みで、09:44:49 に開始した（journal id 1020、id ≤ 1023 の時点で実行中）。
2. 検証不合格からの自律復旧と、並行実行（移動した main の上の回帰の再計測）をマージまで確かめる。AXL-51 で自律リトライは動いたが F9 の偽の不合格で終わり、AXL-52〜59 は初回合格だった。F9 の修正の再計測は本物のチケットでまだ一度も起きていない（AXL-55〜59 の証拠に `regressionBasePassed` がない）。方法: `regressionNamesBase` を記録したポリシーで、別のファイルに触れる `axiom-self` のチケットを 2 件同時に起票し、後からマージされる方の報告に `regressionBase`（移動後の main）と `regressionBasePassed: true` が出て合格するかを見る。自律復旧は、最初の実装が見落としやすい境界条件を仕様に明記したチケットで、受け入れテストも条件も弱めずに待つ。
3. Codex の利用上限（`usage_limit_exceeded`）を分類し、解除時刻まで再ディスパッチを止める仕組みを、保護された側（Symphony または Watcher）に入れる。今はどちらもこのエラーを分類しないので、上限後のターンが空費され、起動枠の自動解放の上限を使い切るとチケットは手動でしか解けない状態で止まる（AXL-50）。保護されたコードなので AXIOM のチケットにはせず、Hermes が開発・レビュー・MR で入れる（例: 解除時刻まで止めて運用通知を出し、起動枠の上限を空費しない）。
4. 整形検査の強化（F8 の再レビューの非ブロッキング指摘）: `oxfmt` の異常終了（segfault）が「使用不能」になり無制限に再ディスパッチされる、読めないファイルが名前で挙がらない、変更可能なパスに JS/TS 以外があると毎回「使用不能」になる。
5. 運用スクリプトの手直し: `fetch-lab-main.mjs` がマージ用トークンで読んでいる（読み取り専用トークンに替える）。`axiom-auto-deploy.timer` の結果を `axiom-status.mjs` に出す。
6. 境界ゲートの WORKFLOW 順序への依存をなくす。
7. 根本的な対策（判定を候補と別のプロセスで行う F4 の対策、Slack 表示などの権限分離）は未着手。現状は統合前の独立レビューが唯一の統制。

## 既知の制約

- lab project 1・2 の project access token と lab の root PAT は 2027-01-15 に失効する。更新は認証の変更なので、運用者に確認してから行う。
- タスクのスレッドへの返信は Linear の Workpad にコピーされ、実装エージェントはそれを読む。したがって、タスクのスレッドに書き込める人は誰でもエージェントに指示できる（AXL-49 のレビューの指摘。以前からの性質で、AXL-49 は変えていない）。
- 自動で進むのは Watcher の再起動（systemd のタイマー）だけである。統合と次の起票は Hermes のセッションのバックグラウンドジョブ `pulse.mjs` に頼っており、セッションが終わるか起動し直し忘れると、人が話しかけるまで止まる。`~/axiom` に追跡ファイルの未コミットの変更があると、Watcher の自動再起動は黙って止まり、`integrate-lab.mjs`・`merge-reviewed.mjs` は早送りせずに終了コード 2 で終わる（その間、検証は終了コード 5 で拒否され続ける）。
- Codex の利用上限（`usage_limit_exceeded`）を Symphony も Watcher も分類しない。上限後のターンは空費され（AXL-50 では 3 回 × 8 ターン。それ以上は起動枠の自動解放の上限 2 回が止めた）、上限を使い切ったチケットは `before_run` で止まり、手動の起動枠解放か起票し直しでしか再開できない（次の作業 3）。
- F9 の修正の再計測では、マージゲートは結果名について検証器の報告だけに頼る（base との結び付けと base の全件合格だけを確かめ、計測の誤りは捕まらない）。再計測に使う base の変更可能なコードは以前の候補が書いたもので、F4 と同じ種類の限界がある。`podman run` のタイムアウトは SIGTERM を無視する PID 1 の node を止めないので、620 秒の打ち切りでコンテナが残り得る（以前から）。詳細は [Experiment 10 の残る限界](experiment-10-self-improvement.md#残る限界)。
- Linear のワークスペースは無料プランで課題数に上限がある。上限に達すると起票が止まり、アーカイブかプランの変更に人の判断が要る。
- 整形検査と運用スクリプトの限界は上の「次の作業」4・5 のとおり。F4（同じプロセスでの判定は意図的な偽装に頑健ではない）は [Experiment 10](experiment-10-self-improvement.md#f4-候補と同じプロセスでの判定は意図的な偽装に対して頑健ではない2026-12-23) を参照。

## 未解決の課題

[ロードマップの未解決の課題](roadmap.md#未解決の課題) を参照。
