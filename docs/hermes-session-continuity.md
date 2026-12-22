# 運用エージェント（Hermes）のセッション継続性

## 事象

2026-12-21、Experiment 07B の完了判定と信頼境界の対策を進めていた Hermes のセッションが、ツール呼び出し回数の上限（iteration budget）に達して停止した。AXL-12 の結果確認、12 項目の判定表、独立レビュー、Experiment 08 の準備が残った。Linear には観測記録 AXL-14（`kind:observation`、実行対象外）として記録した。

問題は上限の値ではなく、次の2点である。

- 作業状態が会話の中にしかなく、上限に達すると「次に何をするか」が新しいセッションに引き継がれない。会話の要約（compaction）は残るが、要約は損失がある上に、判定の根拠（どのコミット、どの証拠ファイル）を落としやすい。
- 一時的な作業ファイル（`~/.hermes/cache/scratch`）は24時間で消える。そこに置いた運用スクリプトに依存すると、再開時に手順を再現できない。

上限を引き上げても、同じ停止がより遅く起きるだけで、上記の2点は解決しない。

## 2つのライフサイクルを区別する

|                | Hermes セッション（運用エージェント）                                                     | Symphony の開発エージェント                                            |
| -------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 単位           | 人間との会話（Slack のスレッド）                                                          | Linear チケット1件                                                     |
| 起動・停止     | 人間のメッセージ、iteration budget                                                        | Symphony のディスパッチ、起動枠（journal の `gitlab_launch_reserved`） |
| 状態の正本     | [state.md](state.md)（Git 管理）+ journal / GitLab / Linear                               | journal（SQLite）、MR ブランチ、Linear の状態、ワークスペース          |
| 中断からの再開 | 新しいセッションが state.md を読み、`scripts/axiom-status.mjs` で実状態を確かめて再開する | reconciliation（起動枠の回収、検証の再ディスパッチ、引き継ぎ）         |
| 判定する主体   | なし（判定は検証機構が行う）                                                              | 独立検証と Evidence Gate                                               |

Hermes のセッションが止まっても、Symphony・Watcher・検証・マージは止まらない。開発ループの進行は journal と reconciliation が担い、Hermes の会話には依存しない。Hermes が失うのは運用者としての文脈だけであり、それを会話の外に置けばよい。逆に、Hermes の再開を Symphony の仕組み（チケット・起動枠）に乗せることもしない。運用作業は候補コードと同じ信頼境界の中で動くものではなく、混ぜると権限分離が崩れるため。

## 方針

1. **作業状態の正本は [state.md](state.md)**（2026-12-22 から。それまでは Git 管理外の `~/.config/axiom/worklog/<作業名>-state.md`）。環境、確認済みの事実、進行中の作業とその期待結果、次の作業を置く。証拠そのものは書かず、journal・GitLab・Linear・`~/.config/axiom/evidence/` の場所だけを書く（索引）。節目ごと（コミット、実験の開始と終了、レビュー結果）に更新し、MR で main に入れる。worklog は運用中の細かなメモに限る。
2. **再開手順**: 新しいセッションは、最初に [mission.md](mission.md) と state.md を読み、`node scripts/axiom-status.mjs` で実状態を確かめてから「次の作業」の先頭から再開する。完了したかどうかは、文書の記述ではなく、そこに書かれた証拠の場所（journal の event、コミット、evidence ファイル）で確かめる。
3. **残すべきスクリプトはリポジトリか設定ディレクトリへ**: 繰り返し使う運用スクリプトは `scripts/` に入れてテストする。実験固有の資材は `~/.config/axiom/experiments/<実験>/` に置く。scratch は使い捨てに限る。
4. **長い待ちを会話に持たない**: 実験の完了待ちは、ハーネス（`scripts/experiments/exp08-harness.mjs`）が evidence ファイルに結果を書く形にする。セッションは結果ファイルを読むだけでよく、ポーリングで iteration を消費しない。
5. **判定の根拠は機械可読に**: 完了判定は `docs/experiment-*-evidence.json` に、コミット SHA、journal の event ID、evidence ファイルの場所として書く。会話の要約からは判定しない。

## 未対応

- Hermes 側に、state.md を自動で読み込む仕組みはない。`AGENTS.md` の冒頭と Hermes の skill（`axiom-platform-ops`）の手順で読ませる。
- state.md の更新漏れは検出できない。証拠の場所で完了を確かめる手順（方針2）で補う。
