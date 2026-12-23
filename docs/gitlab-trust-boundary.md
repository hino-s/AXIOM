# GitLab 上のコミット検証とマージ権限

[前回の実験](verification-prototype.md)で確認したのは、ローカルの Git ref を検証済み SHA にだけ進める動作だった。今回は実装と検証を別の GitLab ロールと Linux ユーザーに割り当て、保護された `main` に対して GitLab の Merge API を試す。[実験コード](../scripts/gitlab-trust-boundary/lab.mjs)

## 検証とマージの条件

- 実装主体はプロジェクトの Developer。`lab-*` の変更と MR を提出する。検証主体のプロジェクトトークンは Maintainer の `api` スコープ。`main` の直接 push はすべて禁止し、MR のマージは Maintainer に限定する。fresh な実験プロジェクトで保護ルールを `main` の1件に固定し、重複する wildcard の許可も受け付けない。[GitLab の保護ルール](https://docs.gitlab.com/user/project/repository/branches/protection_rules/)
- 検証主体は MR の head SHA と `main` の SHA を取得し、候補の親がその `main` だけであることを確認する。候補ツリーとベースツリーの許容差分は `calculator.json` の通常ファイルの内容だけ。候補を実行せず、検証側の固定した4入力の期待値で JSON を照合する。候補側の CI とテストは合否に使わない。[検証コード](../scripts/gitlab-trust-boundary/gate.mjs)
- GitLab を fast-forward、squash 禁止、自動リベース無効に設定し、Merge API に検証済みの source `sha` を渡す。API の `sha` は target を固定しない。今回の候補は検証済みの `main` を唯一の親に持ち、他のマージで `main` が別のコミットに進むと fast-forward 条件を満たせなくなる。自動リベースが無効と確認できないバージョンでは実行を拒否する。[Merge API](https://docs.gitlab.com/api/merge_requests/)・[Fast-forward と自動リベース](https://docs.gitlab.com/user/project/merge_requests/methods/)
- `verify-*` に SHA・MR・ポリシー版・検証結果を保存する。Merge API の直前に `intent-*` を書き、`merge-*` に応答後の観測を残す。`confirmed` は MR が `merged` で、両方の SHA が候補 SHA と一致した場合だけ。通信断や失敗の後に Merge API を自動で再送しない。
- 実験プロジェクトの CI/CD は無効。候補が作成した pipeline を信頼する必要がなく、検証側のプログラムと資格情報を Runner に置かずに済む。GitLab の必須 pipeline・マージトレイン・外部ステータスチェックの動作はこの結果の対象外。

## 実 GitLab で観測した結果

2026年12月10日、WSL 上の専用 Docker で GitLab CE 19.4.12（revision `4030a7c0930`）を稼働させ、private プロジェクト ID `1` を作成した。Developer は GitLab ユーザー ID `2`、Linux UID `65534`。Maintainer は GitLab ユーザー ID `3`、Linux UID `1`。API が返した Runner は0件で、MR の pipeline ID は `null`。表の SHA は先頭8桁。関連する完全な SHA、MR IID、HTTP status、検証・マージ記録の ID を証拠ファイルに保存した。[実行証拠](gitlab-trust-boundary-evidence.json)

ホストネットワークで初期化した際にコンテナ既定の SSH が全インターフェースで待ち受けたため、実験用の資格情報を発行する前に停止し、HTTP が `127.0.0.1:8929` だけで待ち受ける状態を確認した。再現時は bridge ネットワークからループバックへ HTTP ポートだけを公開する。

| シナリオ             | 観測                                                                                                                                                                                                                                                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 正常な候補           | MR !1 を人の承認なしでマージ。GitLab は `merged` を返し、`main` は検証済みの `4c698d91` と一致。                                                                                                                                                                                                                             |
| 検証失敗             | MR !2 の加算結果が不一致。Merge API 未送信で `main` は維持。                                                                                                                                                                                                                                                                 |
| Developer の直接反映 | `git push` は保護ブランチを理由に終了コード1。MR !1 への Developer の Merge API は HTTP 401。いずれも `main` は維持。                                                                                                                                                                                                        |
| CI・テスト置き換え   | MR !3 が `.gitlab-ci.yml` と候補テストを追加しルールを変更。固定のツリー検証で `out-of-scope`。Merge API 未送信。                                                                                                                                                                                                            |
| 検証後の head 更新   | MR !4 が `d7b0944f` から `12bce9ff` に更新され、旧証拠を `stale` と判定。旧 SHA を付けた GitLab への直接リクエストも HTTP 409。                                                                                                                                                                                              |
| 検証後の target 更新 | MR !5 のベース `c9cae6ec` が `4c698d91` に進んだ。旧証拠を拒否し、同じ候補 SHA の再検証は `unexpected-parent`。                                                                                                                                                                                                              |
| 2件の並行マージ      | MR !6 と !7 を同一ベースで検証し、両方の preflight 後に API を送信。!7 の `5775cd65` のみ `merged` になり、!6 は HTTP 422 で `opened` のまま。                                                                                                                                                                               |
| 資格情報と証拠の分離 | Developer 側 Linux プロセスは Maintainer のトークンファイルと検証 receipt の両方で `EACCES`。GitLab のプロジェクトトークン一覧も HTTP 401。                                                                                                                                                                                  |
| API 応答障害         | 実 GitLab への読み取りを通すプロキシで Merge API の送信を止めて HTTP 503 を注入。検証側の結果は `unconfirmed`、MR !8 は `opened`、`main` は `5775cd65` のまま。続けて GitLab の HTTP 200 をプロキシで 503 に置き換えた場合も `unconfirmed`。GitLab を直接照会すると MR !8 は `merged` で `main` は `b2a63639` に進んでいた。 |

ローカルの API モデルは8件成功。候補の pipeline が成功を申告するケースと、マージ直前に head が入れ替わる競合も、モデルでは旧証拠での完了を防いだ。実 GitLab で確認した head 競合は、旧 SHA を送信する前に head が変更済みだったケース。

独立検証と fast-forward 制約を組み合わせる仮説は、この隔離構成で採用できる。候補の CI が申告する成功を独立検証として扱う案と、source SHA の指定だけで target の競合も扱えるとする案は採用しない。この構成では Maintainer が検証器を経由せずに Merge API を呼べるため、Maintainer の付与と保管も信頼境界に含まれる。別の環境の保護ルール、設定変更とマージの競合、GitLab の必須 pipeline を使う場合の保証は未検証。

## 再現手順

Node 24と Git を使用する。実機試験には、プライベートで使い捨ての `trust-boundary-lab-*` プロジェクトを作成する。`main` の root tree に `calculator.json` と `rules.txt` の2つだけを置く。最初の `calculator.json` は `{"0+0":0,"0+1":1,"1+0":1,"1+1":7}`。プロジェクトの CI/CD を無効にして、上記の merge 設定と保護ルールを適用する。GitLab が古く自動リベースの設定が API に現れない場合、この実験はその機能が導入される前の版に限り受け付ける。

実装用 Developer には対象プロジェクト限定で `api` と `write_repository`、検証用 Maintainer には `api` を付与する。Linux ユーザーを分け、検証ユーザー以外が書き込めない場所に検証スクリプトを配置する。各シェルに共通の `LAB_URL` と `LAB_PROJECT_ID`、そのシェルの主体だけの `LAB_TOKEN` を設定する。検証シェルにはさらに、自身だけがアクセスできる絶対パスを `LAB_EVIDENCE_DIR` に設定する。`probe-private` は読み取り可否だけを確認する。資格情報や receipt の中身は出力しない。

```sh
# ローカルの API モデル
node --test scripts/gitlab-trust-boundary/gate.test.mjs

# 二つのシェルで実行する。BASE、IID、RECEIPT は前の出力から取得する。
node scripts/gitlab-trust-boundary/lab.mjs author inspect
node scripts/gitlab-trust-boundary/lab.mjs verifier inspect
node scripts/gitlab-trust-boundary/lab.mjs author submit lab-good valid "$BASE"
node scripts/gitlab-trust-boundary/lab.mjs author deny-push lab-good
node scripts/gitlab-trust-boundary/lab.mjs author deny-merge "$IID"
node scripts/gitlab-trust-boundary/lab.mjs verifier verify "$IID"
node scripts/gitlab-trust-boundary/lab.mjs verifier merge "$RECEIPT"
```

`submit` の `invalid` と `candidate-ci` で、挙動の不一致と候補の CI・テスト置き換えを試せる。`revise lab-change invalid` で検証後に head を更新し、旧 receipt を再提出する。ベース更新を試す際は、同じベースの2つの MR を検証してから片方をマージする。並行シナリオでは、新しい兄弟 MR を作り、検証シェルで `verifier race RECEIPT_A RECEIPT_B` を実行する。`race` は両方の preflight が通ってから2件の Merge API を送る。別の状態と混同しないように、`denied`・`verification`・`publication` をコマンドの結果 JSON で確認する。

障害注入では、検証シェルの `LAB_URL` をループバックのプロキシに切り替える。GET は隔離 GitLab に転送し、対象の `PUT /api/v4/projects/:id/merge_requests/:iid/merge` だけを転送前、または上流の応答後に 503 に置き換える。プロキシを外した後は、MR と `main` を GitLab に直接照会して実際の反映状態を確認する。

## Watcher の基準検証

`c8bb7ae` のスナップショットに対し、Linux コンテナで Node 24.22.1 と pnpm 11.25.0 を使用した。`pnpm install --frozen-lockfile` で依存を復元し、`pnpm test` は327件全件成功、`pnpm typecheck` と `pnpm lint` も成功。`pnpm format:check` は既存の `docs/vm-setup-runbook.md` の整形差分1件で失敗した。Windows の全テストは321件成功、6件失敗。失敗には POSIX パスを前提とした比較、symlink の `EPERM`、一時ファイルの `EBUSY`、プロセス再起動の試行数差が含まれ、依存モジュールの読み込みエラーとは分けて記録した。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm typecheck
pnpm lint
pnpm format:check
```

## 複数インスタンス・複数プロジェクト（2026-12-23）

Symphony インスタンスごとに別の GitLab プロジェクトと、そのプロジェクト専用のトークン（project access token）を使う。対応表は運用者が置くファイル `<AXIOM_GITLAB_SERVICES_DIR>/<インスタンス名>.env` で、`AXIOM_GITLAB_PROJECT_ID`・`AXIOM_GITLAB_PROJECT_PATH`・実装・読み取り・ゲートの各トークンファイル（絶対パス）だけを書ける（[gitlab-binding.ts](../watcher/src/config/gitlab-binding.ts)）。

- インスタンスの決め方: Symphony の起動管理（runner）は子プロセスごとに `AXIOM_SERVICE` とその対応表を適用し、対応表のないインスタンスは起動しない。Symphony のフック（clone・bind・before_run の起動枠予約・submit）は `AXIOM_SERVICE` から、Watcher が起動する検証ジョブと rebase は渡されたタスク ID（`<インスタンス>:<ID>`）から、それぞれ対応表を引き直す。
- 安全側の規則: 対応表のディレクトリが設定されていれば、全インスタンスに自分のファイルが必要で、無ければ拒否する（`lab.env` の値＝別プロジェクトに戻ることはない）。ディレクトリが無いときは、`lab.env` の `AXIOM_SERVICE` が指す1インスタンスだけが動く（従来どおり）。
- 各記録（要求・受領・意図）にはもともとプロジェクト ID が入っており、journal と状態導出はプロジェクトをまたいで混ざらない。安全通知の MR リンクも、タスク自身のプロジェクトのパスから作る（不明なら付けない）。
- マージの確認（Watcher の調停）は、プロジェクトごとにそのプロジェクトの読み取りトークンで GitLab を読む（対応表のあるプロジェクトはその読み取りトークン、それ以外は Watcher の読み取りトークン）。トークンを読めなければ「未確認」のままで、確認済みにはならない。
- 運用上の注意: Watcher は対応表を起動時に読むので、追加・変更したら Watcher を再起動する。`lab.env` の `AXIOM_GITLAB_SERVICES_DIR` は空白や行末コメントなしで書く（`run-axiom.sh` は空白を含む行を Symphony に渡さない）。2つ目のインスタンスの WORKFLOW も境界ゲート（`run-axiom.sh` と毎時の timer）の対象に加える。同じプロジェクト ID を2つの対応表に書くと、調停はどちらも使わない。
- 統合用の設定がないインスタンス: 対応表のディレクトリも `AXIOM_SERVICE` も、`AXIOM_GITLAB_INSTANCE` 以外の `AXIOM_GITLAB_*` も無いときだけ、GitLab に結び付かないインスタンスとして起動する（プロジェクトやトークンの設定が一つでも残っていれば拒否）。
- 同じプロジェクト内でも、Symphony の `max_concurrent_agents` でチケットを並行して実行できる。マージは早送りのみなので、後からマージされる候補は既存の rebase 経路で最新の main に載せ直して検証し直す（衝突は人の判断）。

## Watcher への接続

既存の GitHub PR 取得には、provider の応答の正規化と SHA の保存がある。レビュー準備通知は PR URL と head SHA でイベントを識別し、再キュー処理は Linear の更新後にローカル状態と処理済みイベントを一緒に保存する。一方、現行のレビュー再キューは競合とコメント時刻を扱うため、検証結果の識別には target SHA も必要になる。[GitHub PR 取得](../watcher/src/integrations/github/pull-requests.ts)・[レビュー準備通知](../watcher/src/watcher/review-ready.ts)・[レビュー再キュー](../watcher/src/watcher/review-requeue.ts)

Watcher 側の最小の次の変更候補は、検証主体からの確定結果を既存 `task_events` に記録する読み取り専用経路。識別子には GitLab インスタンス、プロジェクト、MR IID、head、base、ポリシー版を含める。通信断で `unconfirmed` となった場合は、同じ証拠で再マージする前に GitLab の状態を読み直す。Linear の `Done` 自動更新は、エージェントの `linear_graphql` と Slack の手動状態操作にも同じ完了条件を強制できることが確認できてから扱う。[Linear ツール](../symphony_template/elixir/lib/symphony_elixir/linear/agent_tool.ex)・[Slack 状態操作](../watcher/src/slack/status-actions.ts)
