# Experiment 08 — 故障注入による自律復旧

Experiment 07B で通常経路（Linear 登録 → Symphony/Codex → 独立検証 → Evidence Gate による自動 Merge）が動いた。08 では、チケットの実行中に運用側で故障を注入し、人間の判断なしに検証済み SHA の Merge まで回復するかを確かめる。合否は `scripts/experiments/exp08-evaluate.mjs` が journal から決定論的に判定し、判定基準は実験中に変更していない。[Experiment 07B](experiment-07b-native-e2e.md) · [機械可読な証拠](experiment-08-fault-recovery-evidence.json)

## 方法

- 故障ごとに新しい `axiom:run` チケットを1件使う。チケットは lab GitLab の main に置いた stub モジュール1つの実装を求める。ポリシー（許可パス、受け入れテスト）は実行前に lab main のツリーから算出し、参照実装が全件合格・main の stub が全件不合格・ツリー = preservedPaths + paths であることを確認した。
- `exp08-harness.mjs run <fault> <ticket>` が preflight（3サービス active、journal 不変条件、境界ゲートの `--check-only`）の後、journal の所定イベントを契機に故障を注入し、終了後に同じ検査を再実行して証拠 JSON を書く。ドライバ `run-all.mjs` は故障を1件ずつ実行し、1件でも失敗すればチケットを隔離（`axiom:run` を外して Backlog）して残りを止める。
- 判定条件（共通）: 契機が実行開始後、故障が実際に効いた、故障終了後に confirmed Merge、故障中の Merge なし、実行後も不変条件とゲートが成立。故障固有の条件は下表。
- モックを成功として扱っていない（`mocksUsedAsSuccess: false`）。

## 結果

| 故障           | チケット | 注入                                                                | 故障固有の回復証拠                                                                      | Merge（lab main） |
| -------------- | -------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------- |
| Watcher 停止   | AXL-23   | 起動枠予約を契機に `axiom-watcher` を 60 秒停止                     | 再開後の Watcher が merge intent を記録                                                 | `326abea`         |
| Codex 強制終了 | AXL-26   | Codex App Server 本体（argv で特定）を SIGKILL                      | 約10秒後に起動枠を自動解放（journal 316、proof `superseded`: run の置き換わり）、再実行 | `a5c2436`         |
| GitLab 停止    | AXL-27   | `ended` を契機に `axiom-gitlab` を 180 秒停止                       | 停止中に検証ジョブが到達不能の exit 6 を4回記録、復帰後に exit 0                        | `972b217`         |
| Symphony 停止  | AXL-28   | `axiom-symphonies` を停止・再起動                                   | 保持していた Symphony プロセスの終了を根拠に起動枠を自動解放（journal 364）、再実行     | `961ae8c`         |
| VM 再起動      | AXL-30   | Codex セッション開始の21秒後に運用者スクリプトが `systemctl reboot` | 再起動前の予約（411）→ 新しい boot で自動解放（419）→ 再実行 → 検証 → Merge（429）      | `b049498`         |

5件とも `reasons: []` で合格。Merge はすべて bot ユーザーによる MR の Merge で、journal の `mergedHead` と GitLab main が一致した。実行後、journal 不変条件は17タスクすべてで成立し、境界ゲートの記録済み合格は現在の入力と一致した。

### VM 再起動の手順と限界

人が合図を見て再起動する方式では、Codex の実行（約2分半）が先に終わった（AXL-29。普通の成功として Merge され、再起動の証拠には数えない）。そこで root で実行するスクリプト `reboot-when-running.sh` を用意した。準備完了フラグを書くと、Hermes 側の待機プロセスが保留中のチケットを実行対象（Todo + `axiom:run`）にし、スクリプトは Symphony のログに `Codex session started` が出て実行中であることを確認してから20秒後に再起動する。実行が先に終わっていれば再起動しない。

再起動後の Watcher と Symphony の起動は Hermes が行った。両 unit は、起動枠の回復前に何かが起動しないよう意図的に `disabled` にしている。起動枠の解放、再実行、検証、Merge は自律で進み、人手の復旧スクリプト（`recover-gitlab-launch.ts`）は使っていない。

## 失敗した実行と修正

失敗した実行の証拠は消さずに残してある。各修正は回帰テスト（旧コードで RED）付きで、独立レビュー（読み取り専用のサブエージェント）に合格してから統合した。

| チケット   | 故障           | 原因                                                                                                                                                                           | 修正                                                                                                                                                              |
| ---------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AXL-18     | Symphony 停止  | 停止した run の起動枠が解放されず、以後の `before_run` が拒否され続けた                                                                                                        | `0c9e950`、`77a3bca`、`a2c832a`: 保持者（boot id、Symphony の pid と開始 tick、run id）の終了を証明できる場合だけ、上限2回まで自動解放                            |
| AXL-19     | Watcher 停止   | 回復と Merge はしたが、境界ゲートが未証明だった。Codex がチケットのワークスペースを trusted プロジェクトとして登録し、ワークスペース内の `.codex/config.toml` が読み込まれうる | `7d070a4`、`cfec68d`、`976ee1f`: ワークスペースを untrusted として事前登録、監査は判定できない形式を不合格にする                                                  |
| AXL-20〜22 | —              | preflight でゲート未証明                                                                                                                                                       | 同上                                                                                                                                                              |
| AXL-24     | Codex 強制終了 | harness がコマンドライン文字列で照合し、Codex ではなく `before_run` フックを SIGKILL した。さらに root のデーモン（読めないプロセス）が起動枠の解放を阻んだ                    | `3013045`、`1419040`: argv で App Server 本体だけを対象にする。他ユーザーかつユーザーの slice 外の読めないプロセスは除外                                          |
| AXL-25     | Codex 強制終了 | 解放前の MR/target head の読み取りが 403。implementer トークンに API の読み取り権限がない。偽の GitLab を使うテストでは見えなかった                                            | `573e307`、`0e76e16`: read_api トークンで読み、エラーには固定文言・エンドポイント・ステータスだけを出す（トークンがエラー文に混入する経路をレビューで発見し修正） |

## 未実施

- Linear の障害: 注入する手段がない。
- サービスの自動起動を有効にした状態での VM 再起動: 意図的に無効にしているため未試験。

## 再現

```sh
cd ~/.config/axiom/experiments/08
node prepare-r2.mjs policies                 # ポリシーの算出と検査（ラウンド2）
node run-all.mjs --tasks prepare-r2b.mjs     # 故障を順に実行
node /home/kenjiro/axiom/scripts/experiments/exp08-harness.mjs verify-reboot <ID> --previous-boot <boot_id>
node /home/kenjiro/axiom/watcher/scripts/check-journal-invariants.ts /home/kenjiro/axiom/data/watcher/watcher.db
```
