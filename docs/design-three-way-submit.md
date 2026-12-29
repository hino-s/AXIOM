# 通常提出の三方向マージ

AXL-83 では古い作業ツリーを最新 main に重ね、AXL-82 が
`watcher/src/slack/app-mentions.test.ts` に追加した 125 行を削除した。
許可ファイル内でも他チケットの変更を残し、同じ箇所の競合では提出を止める。
実リポジトリで親 SHA、両者の内容、削除、再提出、失敗時の HEAD・index・提出先を確認する。

## 手順と停止条件

1. fetch 後の origin/main を base、HEAD との merge-base を B とする。
   前回候補も旧 main を親に持つので、前回分を含む変更を取り出せる。共通祖先がなければ拒否する。
2. B を一時 index に読み、従来の障害注入後に許可パスだけを削除込みで登録する。
   B を親に仮コミットを作り、merge-tree --write-tree で base と統合する（仮コミットの親は B だけなので git が選ぶ merge-base は B になる。念のため `merge-base --all base 仮コミット` が B と一致することを確かめ、違えば拒否する。検証イメージの git 2.39 は --merge-base を持たないため使わない）。
   B と base が同じなら通常の許可差分になる。merge-tree は `GIT_ATTR_SOURCE=<base>` で実行し、
   作業環境の .gitattributes（エージェントが書ける）の merge=union などで競合停止を回避させない
   （git 2.42 以上で有効。本番ホストは 2.52。2.39 では無視される）。
3. 競合なら stale-base conflict と両 SHA、ファイル一覧を JSON で出し、非ゼロ終了する。
   HEAD と通常 index は維持し、競合結果は push しない。Symphony は after_run の失敗を無視し、
   チケットは In Review（active_states 外）のまま新しい候補なしで止まる。自動の再試行はない。
   フック自身も再試行や競合解消をせず、Rework へ戻すこともしない（同じ古い作業環境で再実行して
   同じ競合を繰り返すため）。Rework に戻すだけでも、HEAD と B が変わらないので通常は同じ競合を
   繰り返す。運用者は現在の main で起票し直す（または作業環境を作り直してから戻す）。並行チケットは変更
   パスを重ねない運用とし、この停止は例外として扱う。
   [検証後の競合再実装](design-rebase-conflict-rework.md) のイベントは発行せず、
   既存の run.conflict は引き続き専用パッチ経路を通る。
4. base との差を rename 検出なしで照合し、許可外なら拒否、空なら提出しない。
   統合後の木で判定待ち候補の重複を除き、base を唯一の親とする候補を作る。
   次回に他者の変更を取り消さないよう統合で変わった許可ファイルも同期する。
   HEAD と index を候補に合わせ、親を確認して lease 付きで push する。
   Git エラーでは停止する。push 失敗時にはローカル候補が残り得る。

## 残課題と配備

起票時の名前だけでは後続の回帰テスト追加を保護できない。run-node-policy.mjs は
regressionNamesBase が記録され、候補の base と異なる場合には既に再計測する。
未記録のポリシーでも候補の base から保護対象名を再計算する案を別途検討する。
変更可能なテストファイルの保護範囲も別途確認する。今回は検証側を変更しない。

保護対象のフックを MR 経由で ~/axiom に反映する。実機の WORKFLOW.md の after_run が
毎回 $AXIOM_ROOT/scripts/gitlab-workspace-hook.mjs を Node で起動する構成なら再起動は不要。
この作業ツリーの scripts/autonomous-loop/WORKFLOW.md は lifecycle.sh collect を呼び、
symphony_template/elixir/WORKFLOW.md にも当該呼び出しはない。配備前に実機設定を確認する。
戻す場合は提出を止め、MR を revert して同じ手順で反映し、古い作業ツリーの差分を点検する。
