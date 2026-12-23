# 現在の作業状態（引き継ぎ）

新しいセッションは、次の順で作業を再開する。この文書の記述は索引であり、完了の判断は書かれた証拠（コミット、journal のイベント、証拠ファイル）で確かめる。

1. [ミッションと行動規範](mission.md) を読む。
2. `node scripts/axiom-status.mjs` で実際の状態を確かめる（サービス、Symphony の実行中タスク、境界ゲート、journal 不変条件、指標）。「問題」が出たら、それを先に片付ける。
3. 下の「次の作業」の先頭から再開する。
4. 節目ごと（コミット、実験の開始と終了、レビュー結果）にこの文書を更新し、MR で main に入れる。

Hermes の運用メモ（`~/.config/axiom/worklog/`）と skill（`axiom-platform-ops`）は補助であり、正本はこの文書とリポジトリである。

## 環境（2026-12-22 時点）

| 対象               | 場所                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| リポジトリ         | `~/axiom`（共有 GitLab `http://192.168.0.24/hino-s/axiom`、main は MR 経由のみ）                                                                                                |
| lab GitLab         | `http://127.0.0.1:8929`、project 1（main は保護、マージは Evidence Gate のみ）                                                                                                  |
| Linear             | チーム AXL、lab プロジェクト。実行対象は `axiom:run` 付きのチケットだけ                                                                                                         |
| サービス           | user unit `axiom-watcher`、`axiom-symphonies`、`axiom-gitlab`、`axiom-boundary-gate.timer`（Watcher と Symphony は自動起動しない。VM 再起動後は Watcher → Symphony の順に起動） |
| 設定・秘密情報     | `~/.config/axiom/`（`lab.env`、`secrets/*.token`、`policies/`、`evidence/`）。候補コードからは読めない                                                                          |
| 共有 GitLab の操作 | `node ~/.config/axiom/shared-gl.mjs`（トークンはファイルから読む）                                                                                                              |
| 公開先             | OKD（`ssh -i ~/.ssh/id_ed25519_okd kenjiro@192.168.200.162`、namespace `hino-s-apps` のみ使用。既存アプリ `agenba` などには触らない）                                           |

## 完了した作業

- Experiment 07B（12項目）と Experiment 08（5故障）を完了し、共有 GitLab main に統合した（MR !2、merge commit `b963728`）。
- 2026-12-22: ミッション・行動規範・完了判定（[mission.md](mission.md)）、信頼境界の実装一覧（[trust-model.md](trust-model.md)）、[ロードマップ](roadmap.md)、[設計判断](decisions.md)、この引き継ぎ文書を追加した。指標の算出（`scripts/metrics/journal-metrics.mjs`）と状態確認（`scripts/axiom-status.mjs`）を追加した。

## 確認した事実（2026-12-22）

- 指標（全期間、2026-12-23 08:50 JST・journal id ≤ 500 時点、`journal-metrics.mjs`）: GitLab 管理タスク 20、confirmed マージ 16、うち自律完了 13（自律完了率 0.65）。自律から除いた3件は、手動で起動枠を解放した AXL-2・AXL-3（07B の電源断復旧）と、再起動後に Hermes がサービスを起動した AXL-30。なお AXL-19 は境界ゲートが未証明のままマージされた実行で、指標の定義上は自律完了に入るが、mission の完了判定は満たさない。検証失敗からの自律復旧は 1件中1件（AXL-15）。AXL-2・AXL-32 の不合格は誤判定（`falseVerdictTasks`、AXL-2 は検証器の不具合、AXL-32 は受け入れテストの過剰適合）として集計から除いた。起動枠の解放は自動 3（AXL-26/28/30）・手動 3（AXL-2/3）。リトライ 3、リードタイム中央値 6.3 分・p90 39.7 分、ゲートが観測したマージのうち合格判定のない head は 0 件。記録した人間の介入 6 件（待ち時間は未記録）、運用エージェントの操作 3 件。マージに達していないのは AXL-1（07B で引き継ぎが消えて Canceled）と AXL-18・24・25（Experiment 08 で隔離）の4件。Experiment 09 の AXL-31〜33 は3件とも自律マージ（[記録](experiment-09-real-project.md#指標experiment-09-の範囲)）。
- 運用通知は実環境で発火している（journal の `ops_alert` は Slack が受け付けた後に記録される）: `merged`、`verification-failed`、`verification-not-concluding`、`stalled`、`launch-slot-recovered`、`host-restarted`。境界ゲート失敗の通知は、ゲートが失敗していないため未発火。
- AXL-6〜11（Slack 通知の改善要求）は Backlog で `axiom:run` がなく、実行されない。AXL-12 は初回合格でマージ済み（自律リトライの証拠にはしていない）。否定対照 AXL-16/17 は Todo のままで、ディスパッチされていない。

## 次の作業

Experiment 09 は完了（[記録](experiment-09-real-project.md)）。ダッシュボードは http://axiom-dashboard-hino-s-apps.apps.sno.192.168.0.252.nip.io/（`cdcffcf`）で公開中で、スナップショットは user timer `axiom-dashboard-snapshot.timer`（10 分ごと、`deploy-okd.mjs --snapshot-only`）が更新する。再デプロイは `node scripts/dashboard/deploy-okd.mjs --sha <confirmed merge>`。チケット準備の資材は `~/.config/axiom/experiments/09/`（`prepare.mjs`、`watch.mjs`、`reverify.mjs`、`verifier-dryrun.sh`。候補コードはすべて `scripts/dashboard/sandbox.mjs` 経由で実行する）。

1. Experiment 10 の Prototype（[ロードマップ](roadmap.md#次-experiment-10--axiom-の自己改善)）: AXIOM のコードを lab GitLab の別プロジェクトに置き、保護パスの変更が検証器に拒否されることを否定対照で確かめる。
2. 最初の自己改善チケットを決める（候補: AXL-11 Slack カードへの MR 表示）。

## 未解決の課題

[ロードマップの未解決の課題](roadmap.md#未解決の課題) を参照。
