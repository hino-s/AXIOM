# Experiment 05 — Autonomous Development Loop

実験の再現用記録。今後の実行環境は、認証済みの Codex App Server と Workspace の直接編集を使う。[Experiment 06](codex-execution-environment.md)

Experiment 01〜04A のコードと証拠を確認した。Experiment 04B に該当する成果物はこの作業ツリーで見つからなかったため、秒・分・時を扱う小さな C の CLI を隔離対象とした。成功条件は、CLI の出力、異常入力の終了コード、出力が空であることで定義した。[Experiment 01](verification-prototype.md)・[Experiment 02](gitlab-trust-boundary.md)・[実行証拠](gitlab-trust-boundary-evidence.json)・[Experiment 03](gitlab-reconciliation.md)・[実行証拠](gitlab-reconciliation-evidence.json)・[Experiment 04A](gitlab-autonomous-state.md)・[実行証拠](gitlab-autonomous-state-evidence.json)

## 接続した既存の経路

| 接続点               | 実装と境界                                                                                                                                                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| チケットの開始・終了 | upstream Symphony の `Memory` Tracker に dispatchable なチケットを登録し、既存の Orchestrator・AgentRunner・Codex App Server を使う。`after_create` で作るチケット固有の Workspace を再起動後も共有し、`after_run` が候補を回収する。                                 |
| 開始前の予算         | App Server 起動の直前に専用領域で試行を排他的に予約する。同一枠は再起動後も消費済みで、別の Intent を増やしても Agent を再起動できない。失敗を保存した後だけ次の枠を開く。2枠の終了後は実験制御側が実行を止める。他のチケットを含む本番スケジューラへの適用は未検証。 |
| 検証結果の受け渡し   | 失敗報告には再現コマンドか、引数・期待値・観測値の差と対象コミットを入れる。再起動する Symphony が前回候補と報告を次のタスク入力に含める。                                                                                                                            |
| GitLab と Watcher    | GitLab の保護ブランチと fast-forward ポリシーを再利用する。固定の task／generation／MR の束縛と試行ごとの証拠を既存 inbox に渡し、Watcher が読み取り専用 API で `merge-confirmed` を導出する。                                                                        |

Symphony は通常、Linear の terminal state を見て実行を停止し、active state を使って再配信する。今回の Memory Tracker は Linear の表示状態と独立しており、実装側には Linear の状態変更ツールを提供しなかった。偽の `Done` から管理対象のステータスフックを起動しないことと、ローカル確認済み結果の `GitLab Merged` 同期を再起動後に復元できることは、既存の Linear モデルテストで再確認した。隔離 Linear への接続と権限の実地試験、現行 Symphony の Linear アダプターへのこの境界の適用は未実施。デプロイや本番の `Done` は実験に含めていない。[Symphony の起動・停止](../symphony_template/elixir/lib/symphony_elixir/orchestrator.ex)・[Memory Tracker](../symphony_template/elixir/lib/symphony_elixir/tracker/memory.ex)・[Linear モデル試験](../watcher/src/watcher/gitlab-reconciliation.test.ts)

## 独立検証

候補に許可した差分は `app.c` だけ。GitLab から読み戻した head のファイルの SHA-256 を、独立検証の対象バイト列と照合する。候補の親は検証時の保護された `main` に一致する必要がある。コンパイラの型診断、警告のエラー化、GCC の静的解析を通し、2回のビルドのバイナリ SHA-256 を比較してから受け入れケースを実行する。最初の `duration-cli-v1` は16ケース、最終版の `duration-cli-v2` は19ケースを使う。GitLab の Merge と Watcher の確定はいずれも同じコミットに紐づく。[独立検証](../scripts/autonomous-loop/verify.py)・[GitLab 接続](../scripts/autonomous-loop/gitlab.mjs)

候補実行コンテナには、読み取り専用の候補バイナリだけを渡す。ネットワークを割り当てず、非 root、capability なし、読み取り専用 root、実行時間・出力・メモリ・プロセス数の上限を設定した。期待値、検証結果の保存先、GitLab トークン、Docker ソケットは外側にある。検査用プログラムで関連する環境変数が存在せず、検証器・inbox・制御ディレクトリ・Docker ソケットが読み取れないことを確認した。[隔離プローブ](../scripts/autonomous-loop/isolation.c)

## エージェントの評価と設計判断

有効なクラウドモデル認証を得られなかったため、公開 Qwen2.5-Coder-3B-Instruct の量子化重みを `llama.cpp` で起動し、実 Codex CLI の App Server から接続した。推論サーバーと Symphony は外部公開のない名前空間を共有し、GitLab と検証コンテナは別にした。初回の Codex は C の案を応答で返したものの、Workspace は更新しなかった。続くプロトタイプでは単一の完全な C コードブロックも候補として機械的に取り込む方式を採用し、次のターンに候補と失敗報告を直接含めた。判定、試行予算、Merge はモデルの応答から決めない。

実験で pstack を起動する設定や呼び出しは確認できなかった。取り入れたのは、独立した検証、実行で設計仮説を選ぶこと、手順と検証器を分ける考え方。pstack の効果を比較する対照実験は行っていない。[講演](https://www.youtube.com/watch?v=O_zcc6Xl12g)・[pstack](https://github.com/cursor/plugins/tree/main/pstack)・[ローカルモデル](https://huggingface.co/bartowski/Qwen2.5-Coder-3B-Instruct-GGUF)・[推論 API](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)

## 試行から変更した点

- ワークスペース更新だけを候補の入力とする方式を棄却した。3B モデルはソースを応答に返したため、今回の候補入力に限って完全な C ブロックを一つだけ受け付ける。
- 初期の再試行では MR 更新後の `checking` を待つ間に期限を超過した。停止後の GitLab API では、プロジェクト 4 と 5 のブランチ、MR の head、`diff_refs.head_sha` が新しい SHA に揃っていた。最終版では検証対象の SHA を揃える条件を維持し、サーバー側の Merge 条件は既存ゲートと Merge API に委ねる。[GitLab の Merge Request API](https://docs.gitlab.com/api/merge_requests/)
- v1 の境界値修正では、0600 の候補を権限を絞った収集フックが読めなかった。最終版では候補を所有する非 root UID で上限付きで読み、信頼側で保存する。回収した応答案から単位なしの `86400` が落ちる回帰も見つけたため、上限の秒入力を含む3ケースを v2 に追加した。

## 実験結果

隔離 GitLab CE 19.4.12 のプロジェクト 8、MR !1 で、Symphony が実際の Codex を2回起動した。初回候補は19ケースに合格したため、事前設定した故障注入で提出コミット `4272b2b1dbea805c90472077bfab26b13a3c9c68` にビルドエラーを発生させた。ゲートは Merge を保留し、Watcher は `awaiting-verification` を維持した。再起動した Symphony がコミット SHA、GCC の診断、再現コマンドとソースを渡すと、2回目の Codex がエラーを解消した。新しい候補は19ケースすべてに合格し、GitLab は fast-forward で反映した。`main`、MR の実測結果、Watcher の SQLite 確認イベント 6 はいずれも `6a094bc0a05f60a22fa52b07703a7a314a7ec51b` を指す。[実行証拠](autonomous-development-loop-evidence.json)

| 測定項目           | 結果                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 独立検証           | GitLab 提出後は2候補中1合格。故障注入前の候補は2つとも合格                                                                                                                     |
| 実装試行           | 2枠。再起動後にも試行1の記録が残り、実行中の二重起動と予約の再使用は終了コード73で拒否                                                                                         |
| 人間の介入         | 成功試行中の個別承認0回、手作業による候補修正0回。事前の環境準備と試行間の実験設計変更は集計外                                                                                 |
| トークンと時間     | Codex 報告は入力14,576、出力686、計15,262トークン。制御側の計測開始から反映確認まで131.81秒。クラウド API 課金0、ローカル計算費は未計測                                        |
| 自然失敗と対照実験 | 先行試行で GCC の符号付き比較、入力の受理範囲、無効入力時の出力を検出。手書きの対照候補は別プロジェクトで v1 の16ケース、実 Merge、Watcher 確認に成功し、v2 でも19ケースに合格 |

Linux では frozen lockfile の依存復元、Watcher 340件、従来の実験14件とゲートの追加回帰テスト1件、型チェック、Lint、Knip が成功した。リポジトリ全体のフォーマット検査には `docs/verification-prototype.md` と `docs/vm-setup-runbook.md` の既知差分が残る。

成功したのは、故障注入した1件の回復まで含めた Merge 確認。自然発生した失敗から Merge まで到達する再現性、同時に複数のチケットが動く実 Symphony での障害隔離、隔離 Linear における権限・Automation・状態同期は未実証。次の実験候補は、既存 Linear アダプターを用いた偽の `Done` からの実行復元と、複数タスクのうち1件だけが予算を使い切るケース。

## 再現手順

WSL/Linux で `mktemp -d /tmp/orchestrators-loop-lab-XXXXXX` を使って専用領域を用意し、その領域だけを使用する Docker デーモンのソケットを `DOCKER_HOST=unix://$LAB_ROOT/docker.sock` に設定する。同名のコンテナが他用途に存在するデーモンには接続しない。

1. GitLab CE 19.4.12 を `gitlab-loop-lab` として `--network none`、`external_url 'http://127.0.0.1:8929'` で立ち上げる。Qwen の GGUF は `loop-model-lab` の `llama-server` で、`--network none --alias qwen-coder --host 127.0.0.1 --port 8081 -c 16384 --jinja` を使って提供する。正確なイメージとモデルの識別子は証拠 JSON を参照する。
2. upstream の `symphony_template/elixir` を `$LAB_ROOT/symphony` にコピーする。`elixir:1.19-otp-28` で `MIX_HOME=/symphony/.mix` を使い、`mix local.hex --force`、`mix local.rebar --force`、`mix deps.get`、`mix compile` を実行する。Linux 版 `@openai/codex@0.112.0` は `$LAB_ROOT/agent-tools` に展開する。
3. `scripts/autonomous-loop/` を `$LAB_ROOT/harness` にコピーする。`codex.toml` を `$LAB_ROOT/agent-home/config.toml` に置いて、`agent-home` を UID 65534 所有・`0700` にする。`control` と `inbox` は監督側が所有し、`workspaces` は Symphony が使用する。`start-agent.sh` は Agent にプロンプト、Workspace、ローカルモデルだけを渡す。
4. 依存を復元したリポジトリ写しを `/work`、専用 inbox を `/inbox` にマウントした `node:24.22.1-bookworm` を、`loop-gitlab-control` の名前で GitLab のネットワーク名前空間に参加させる。保持コマンドは `sleep infinity`。検証ホストとは Docker API と標準入力で受け渡し、候補には Docker API を渡さない。

```sh
export LOOP_TASK=boundary LOOP_RETRY_MODEL=loop-model-retry
bash "$LAB_ROOT/harness/start-agent.sh" "$LAB_ROOT" 1
python3 "$LAB_ROOT/harness/run.py" "$LAB_ROOT" < /path/to/isolated-gitlab-bootstrap-token
```

`loop-model-retry` は `loop-model-lab` と同じネットワーク・API 設定で起動し、証拠 JSON に記載した 7B の重みを読み込ませる。初回の 3B と再試行の 7B の選択は試行前に固定した。同じモデルを使う追試では `LOOP_RETRY_MODEL` を、単位対応の機能追加を再試行する場合は `LOOP_TASK` を省略する。独立検証だけを実行するには、専用 Docker デーモンを指した状態で `python3 scripts/autonomous-loop/verify.py /path/to/app.c` を使う。

トークン入力は専用 GitLab だけで有効な試験用管理資格情報。制御側のみが受け取り、プロジェクト限定の Developer、Maintainer、`read_api` を作成する。通常の候補処理に承認操作はない。テスト費用、時間、トークン、実行した各段階は [機械可読な証拠](autonomous-development-loop-evidence.json) に記録する。
