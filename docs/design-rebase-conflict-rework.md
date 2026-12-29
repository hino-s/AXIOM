# リベース競合時の再実装

- 検証終了 4 の後、再構成終了 5 の JSON で現行枠の conflict、競合ファイル、旧 head、新ベースを確認し、gitlab_rebase_conflict_rework を記録する。
- チケット全世代の journal で最大 2 回とする。判定のない競合分だけ試行番号を延ばし、不合格の上限は維持する。
- Linear ミラーが日本語コメント、再試行予約、Rework 更新を順に行う。通信失敗時は同じキーで再開し、旧枠の再検証を止める。検証と再構成は競合済みの枠または head に対して終了コード 3 を返す。
- before_run の起動枠の空きを確認して予約を記録する前に信頼済みフックで対象ブランチを取得し、競合後の作業ツリーを初期化する。失敗時は枠を取らず、次の before_run で再試行する。旧 head は再利用せず新 SHA を通常通り全検証する。
- 3 回目の競合、範囲外、履歴異常、不正な出力は従来の拒否通知で人に戻す。実装者の権限は変えない。

## 再設計（3 回連続の不合格を受けて）

上記の before_run 初期化案を撤回する。孤児と再配信が重なっても共有ファイルを消さず、
競合後は新しい main に対して明示した差分だけを提出する。権限と独立検証は維持する。
以下の行番号は d14fe02。Watcher のファイルは watcher/src/ 以下を示す。

### 引き渡し時の保証

- watcher/gitlab-verification-dispatch.ts:120-146,158-199 は現世代の予約済み未判定枠と
  Linear のチーム・引き渡し状態を確認し、検証 4 → 再構成 5 → reason=conflict を扱う。
  persistence/gitlab-journal.ts:181-209 は保持中の同一枠を拒み、次枠には再試行予約を要求する。
  In Review が非 active なら通常の新規起動はないが、既存 run の終了は条件にない。
- symphony_template/elixir/lib/symphony_elixir/ 以下の agent_runner.ex:54-58 と
  orchestrator.ex:949,976-992 では終了時や引き渡し時に after_run が走り得る。
  workspace.ex:397-422 は sh を待つ Task を停止する。子孫の終了確認はない。
  300 秒後の孤児はレビューの観測で、生成済み lab WORKFLOW はこの checkout にない。
- watcher/launch-slot.ts:53-90,212-235 の workspaceProcesses は予約失敗後の回収判断用。
  祖先を除いた cwd 等の瞬間観測で、空き枠では通らず、観測直後の進入も防げない。
  Watcher が一つでも共有 workspace の reset は安全にならない。
- scripts/gitlab-rebase-candidate.mjs:88-119,131-142 は実装者資格と一時 bare repo を使い、
  競合時は push 前に終了する。同じ lease で旧 head から lab 枝だけを main に戻せるが、
  ローカルには届かず、push 後 journal 記録前に停止すると競合の手掛かりを失う。
  中間 push は省き、旧 head を最終提出の lease に使う。

### submit が保証する範囲

scripts/gitlab-workspace-hook.mjs:42-48,51-69,72-102,103-131 では初回 clone と
今回追加した rework を除き、次の起動時に main を展開しない。引き渡し後に両枝を fetch し、
soft reset と通常の reset で HEAD と index を base に合わせ、許可パスを add する。
差分なし・同一候補の分岐を除き、コミット後に HEAD^ == base を確認する。
旧コミットは親から外れるが、作業ファイルには旧内容が残る。三方向マージがないため、
同じ行の変更も衝突を報告せず main を巻き戻せる。指示と親検査だけでは足りない。

### 採用案 — 競合後だけ固定した main へのパッチを提出する

1. Watcher は既存の競合イベントを「次回は新規作成」の根拠にする。再試行予約前に
   信頼側の一時 repo から記録済み base のソースを Git 管理情報なしで、既存の読取可能な
   領域に SHA 別に公開する。完成後に rename し、再開時も同じキーを使う。準備不能なら
   Rework に進めない。DB 内で Git を実行しない。共有作業ツリーも lab 枝も変更しない。
2. watcher/gitlab-linear-mirror.ts:119-167 のコメントに参照先と提出方法を加える。
   Codex はその内容を作業領域内の別ディレクトリにコピーして実装・試験し、base との差分を
   世代・試行・base 別のパッチとして置く。before_run の競合処理は枠予約だけに戻す。
3. 信頼済み submit は journal の現行枠と起動時の run ID が一致する場合だけ受理する。
   競合由来の枠では通常の add に戻さず、パッチを一度だけ読み、一時 clone で両枝を取得。
   main が指定 base、lab 枝が競合 head のままなら、空の変更を拒み、
   git apply --check --index と git apply --index で同じ入力を適用する。
   許可範囲・親・新 SHA を確認し、旧 head 指定の lease で push、通常の全検証へ。
   枠不明、古い run、枝移動、適用失敗は push せず理由を通知し、自動で枠を増やさない。
   検証時の main 再移動は既存の stale 判定に任せる。意味上の誤りは独立検証の対象。
   共有領域の初期化が消えるため、新しいプロセス間ロックは不要。

### 差分の整理

- 残すものは競合 JSON の分類、全世代で 2 回の上限、不合格予算の分離、旧枠・旧 head の拒否、
  ミラーの再送制御、指標と不変条件、scripts/codex-workflow-gate.mjs:38-40,115 の
  試行上限と現行枠照合。分類・上限・ゲート・指標・回収の既存テストも残す。
- 外すものは hook の rework、scripts/verification/rebase.mjs:71-80 の初期化、
  watcher/launch-slot.ts:164-207 の reset 子プロセス管理、予約スクリプトの専用引数、
  persistence/gitlab-journal.ts:210-243 の準備コールバックとそのための二段階判定。
  watcher/launch-slot.test.ts:353 以降と rebase の reset 専用試験は共有ファイル不変の試験に替える。

### 実装前のプローブ（fixture 限定）

ルートから Bash で実行する。実サービス、実トークン、運用 DB は使わない。

```bash
export TMPDIR=/tmp
node --conditions=test --test watcher/src/watcher/{launch-slot,gitlab-verification-dispatch,gitlab-reconciliation}.test.ts scripts/{verification/rebase,metrics/journal-metrics}.test.mjs
(
set -eu
cd -P "$(mktemp -d)"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init -q -b main
git config user.name fixture
git config user.email fixture@example.invalid
echo old > f; git add f; git commit -qm initial
git switch -qc lab; echo candidate > f; git commit -qam candidate
old=$(git rev-parse HEAD)
git switch -q main; echo upstream > f; git commit -qam main
git clone -q --bare . remote.git
git switch -q lab; git reset -q --soft main; git reset -q
git add f; git commit -qm submit
test "$(git rev-parse HEAD^)" = "$(git rev-parse main)"
test "$(git show HEAD:f)" = candidate
git diff "$old^" "$old" > stale.patch
git clone -q -b main remote.git fresh
cd fresh
if git apply --check --index ../stale.patch; then exit 1; fi
echo added >> f; git diff > ../new.patch; git restore f
git apply --check --index ../new.patch
git apply --index ../new.patch
grep -qx upstream f
git -c user.name=fixture -c user.email=f@example.invalid commit -qm new
git push --force-with-lease=refs/heads/lab:$old origin HEAD:refs/heads/lab
if git push --force-with-lease=refs/heads/lab:$old origin HEAD^:refs/heads/lab; then exit 1; fi
)
```

短縮タイムアウトで待機親だけを終了し、二つの sh が同じ cwd に残ることを測る。

```bash
(
set -eu
cd -P "$(mktemp -d)"
timeout --foreground -s KILL 0.3 sh -c 'sh -c "echo \$\$ > old; sleep 3; echo done > late" & wait' || { rc=$?; test "$rc" = 124 || test "$rc" = 137; }
sh -c 'echo $$ > new; sleep 1' & second=$!
sleep 0.2
for p in "$(cat old)" "$(cat new)"; do test "$(readlink /proc/$p/cwd)" = "$(pwd -P)"; done
wait "$second"; sleep 3; test -s late
)
```

これは Elixir の実測を代替しない。採用条件は隔離環境で読取専用ソースが見え、
after_run でも run ID を照合できること。特に別 Task の引き渡しでは
workspace.ex:404-410 が ID を消し得る。未確認なら実装を保留し、権限を広げて補わない。

### Phase 1 の確認記録（d14fe02、ホスト実測待ち）

**A — 公開場所。** 実機 symphonies/axiom-self/elixir/WORKFLOW.md:71-73 の
axiom-candidate は :minimal（基本システム領域）、ホーム以下の
.local/share/mise、.local/share/corepack-bin、.cache/node/corepack、
.npm-global/lib/node_modules/@openai/codex、.codex/tmp、.codex/plugins を読取可とする。
:slash_tmp、:tmpdir、:workspace_roots の直下と配下は読み書き可で、
workspace の .git、.codex、.agents は読取のみ。ツール領域は公開に流用しない。

チケット直下に既存項目と並ぶ新規ディレクトリを毎回作る。SHA と乱数で識別し、
信頼側で完成したツリーを固定した親ディレクトリの fd 相対で上書き禁止の rename で公開する。
同名やリンクには触れず、再開時も既存内容を信用しない。既存ファイルの削除・reset はしない。
:slash_tmp では別チケットからも同一 UID で読取・改変でき、清掃で消える可能性もある。
どちらも読取専用の保証はない。改変は実装や試験を誤らせ得る。信頼側は公開物を実行せず、
固定 SHA の新規 clone に提出差分だけを適用し、許可パスと独立検証を維持する。
これで公開物の改変が直接混入する経路は断てるが、適用可能な誤変更は残る。
probe-a.sh は可読性、許可外の同一 canary の読取・追記拒否、workspace 書込成功を調べる。
ホストの TMPDIR は許可外のホームを指定し、子にはその下の専用一時領域を渡す。

**B — 現状では引き渡し時の照合不可。** 以下の ex は symphony_template/elixir/lib/symphony_elixir/ 配下。

- agent_runner.ex:21-23,45-58 は run ごとに生成した ID をプロセス辞書に入れる。
  通常の before_run と after_run は同じ呼出元から workspace.ex:219-244,397-414 を通る。
  Task.async の前に env を確定し、閉包から System.cmd に渡すのでこの Task 境界では失われない。
  実機 WORKFLOW.md:50-51,64-66 から起動する watcher/scripts/reserve-gitlab-launch.ts:112-113
  は ID を読む。submit も環境を継承するが scripts/gitlab-workspace-hook.mjs:19-28,70-73
  は設定と引き渡し状態を確認するだけで ID を照合していない。
- orchestrator.ex:949,976-992 の停止後の代行は別の Task.Supervisor.start_child で
  after_run を呼ぶ。元の辞書は継承されず workspace.ex:405-407 が環境変数を明示的に消す。
  reserve-gitlab-launch.ts:85-97,112-113 の boot ID と最寄りの beam.smp の PID・開始 ticks
  を submit の祖先と比較しても、同じ VM 内の旧 run と現 run は一致する。代用できない。
- 権限追加なしの案は orchestrator.ex:1396 の起動前に一度だけ ID を発行し、running_entry と
  AgentRunner の両方に渡し、代行 Task にも停止対象の entry から明示的に渡すこと。
  submit は欠落・現行枠との不一致を拒否する。通常終了、代行、同一 VM の旧 run 遅延を
  実測するまで実装移行は保留する。journal から現在の ID を補完すると旧 run も通る。

**C — Git の判定。** probe-c.sh は同じ行に対する旧差分の拒否、新 main の親と内容の維持、
旧 head 指定の初回 push 成功、別の子コミットによる同じ lease の再使用拒否と両枝の SHA を確認する。

### Phase 2b の運用と WORKFLOW への追記案

A・C のプローブと Phase 2a の run ID 照合を前提に、競合時も共有ファイルを維持し、
記録した main の子だけを提出する。再構成プロセスは既定で
`data/symphony/workspaces/<service>/<identifier>` を使う。単一サービスで配置が異なる場合は
Watcher の `AXIOM_TICKET_WORKSPACE_ROOT` にチケット群の親の絶対パスを指定する。

Linux の Python 3 と libc の renameat2 が必要。信頼側の親ディレクトリに一時展開し、
60 秒以内に RENAME_NOREPLACE で公開する。再利用時も同じ SHA から信頼側で毎回作成した
SHA-256 一覧と全階層を照合する。リンクや不一致は拒否し、公開失敗は終了コード 5 の
手動対応に残す。タイムアウトで親に一時領域が残る場合がある。
予約と保持者の記録は同じトランザクションで行う。submit の journal 読取は SQLITE_BUSY 時のみ
200 ms 間隔で計 3 回まで試す。push 直前にも両枝と保持者を確認し、その後の main の移動は全検証で扱う。

Hermes が実機 WORKFLOW の通常の編集指示に次の例外を追記する。フックの引数変更は不要。

> Linear の最新の競合差し戻しコメントに公開元とパッチ名がある場合は、その指示を優先する。
> 共有ツリーと公開元は変更せず、公開元をチケット直下の新しい作業用ディレクトリへコピーする。
> コピーで実装・試験し、生成物を含めずにコメントの diff -ruN コマンドで指定のパッチを残して
> Review に進める。既存の作業や同名のファイルを上書きしない。提出不能なら担当者に理由を伝える。

競合後は同じ世代の検証に失敗しても、直近の公開ベースと同じ作業コピーを使い、試行ごとに新しいパッチを提出する。フックは journal からベースと更新前の候補 SHA を決め、作業領域直下の変更は提出しない。

### 既知の制約

- 競合から提出までに main が進むと提出を拒否し、人手での対応に回す。現時点では追加の試行枠を自動で付与しない。
- 公開した `.axiom-base-*` と作業コピー `work-*` のディレクトリはまだ自動削除しない。
