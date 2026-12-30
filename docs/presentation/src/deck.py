#!/usr/bin/env python3
"""Build the AXIOM presentation deck (16:9)."""
from pathlib import Path

from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
from pptx.oxml.ns import qn
from pptx.util import Emu, Inches, Pt

ROOT = Path(__file__).resolve().parent.parent
FONT = "Yu Gothic"

NAVY = RGBColor(0x0F, 0x17, 0x2A)
SLATE = RGBColor(0x33, 0x41, 0x55)
MUTED = RGBColor(0x64, 0x74, 0x8B)
LINE = RGBColor(0xE2, 0xE8, 0xF0)
BG = RGBColor(0xF8, 0xFA, 0xFC)
WHITE = RGBColor(0xFF, 0xFF, 0xFF)
INDIGO = (RGBColor(0x4F, 0x46, 0xE5), RGBColor(0xEE, 0xF2, 0xFF))
CYAN = (RGBColor(0x08, 0x91, 0xB2), RGBColor(0xEC, 0xFE, 0xFF))
ORANGE = (RGBColor(0xEA, 0x58, 0x0C), RGBColor(0xFF, 0xF7, 0xED))
GREEN = (RGBColor(0x05, 0x96, 0x69), RGBColor(0xEC, 0xFD, 0xF5))
VIOLET = (RGBColor(0x7C, 0x3A, 0xED), RGBColor(0xF5, 0xF3, 0xFF))
ROSE = (RGBColor(0xE1, 0x1D, 0x48), RGBColor(0xFF, 0xF1, 0xF2))
GRAY = (RGBColor(0x64, 0x74, 0x8B), RGBColor(0xF8, 0xFA, 0xFC))

prs = Presentation()
prs.slide_width = Inches(13.333)
prs.slide_height = Inches(7.5)
BLANK = prs.slide_layouts[6]
SW, SH = 13.333, 7.5
page = [0]


def set_font(run, size, bold=False, color=SLATE, italic=False):
    f = run.font
    f.size = Pt(size)
    f.bold = bold
    f.italic = italic
    f.color.rgb = color
    f.name = FONT
    rpr = run._r.get_or_add_rPr()
    for tag in ("a:latin", "a:ea", "a:cs"):
        el = rpr.find(qn(tag))
        if el is None:
            el = rpr.makeelement(qn(tag), {})
            rpr.append(el)
        el.set("typeface", FONT)


def text(slide, x, y, w, h, paras, anchor=MSO_ANCHOR.TOP, align=PP_ALIGN.LEFT, margin=0.05):
    """paras: list of (text, size, bold, color) or str. Each item may also be a list of runs."""
    tb = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    tf = tb.text_frame
    tf.word_wrap = True
    tf.vertical_anchor = anchor
    for side in ("margin_left", "margin_right", "margin_top", "margin_bottom"):
        setattr(tf, side, Inches(margin))
    fill_tf(tf, paras, align)
    return tb


def fill_tf(tf, paras, align=PP_ALIGN.LEFT):
    first = True
    for p in paras:
        if isinstance(p, str):
            p = (p, 16, False, SLATE)
        para = tf.paragraphs[0] if first else tf.add_paragraph()
        first = False
        para.alignment = align
        runs = p if isinstance(p, list) else [p]
        for r in runs:
            t, size, bold, color = r[:4]
            run = para.add_run()
            run.text = t
            set_font(run, size, bold, color)
            if len(r) > 4 and r[4]:
                para.space_before = Pt(r[4])
        if isinstance(runs[0], tuple) and len(runs[0]) > 5:
            para.space_after = Pt(runs[0][5])


def rect(slide, x, y, w, h, fill, line=None, shape=MSO_SHAPE.ROUNDED_RECTANGLE, radius=0.08, lw=1.5):
    s = slide.shapes.add_shape(shape, Inches(x), Inches(y), Inches(w), Inches(h))
    s.shadow.inherit = False
    if fill is None:
        s.fill.background()
    else:
        s.fill.solid()
        s.fill.fore_color.rgb = fill
    if line is None:
        s.line.fill.background()
    else:
        s.line.color.rgb = line
        s.line.width = Pt(lw)
    if shape == MSO_SHAPE.ROUNDED_RECTANGLE:
        s.adjustments[0] = radius
    s.text_frame.text = ""
    return s


def card(slide, x, y, w, h, color, title, body, title_size=18, body_size=14, tag=None):
    stroke, fill = color
    rect(slide, x, y, w, h, fill, stroke, radius=0.06)
    rect(slide, x, y + 0.12, 0.08, h - 0.24, stroke, shape=MSO_SHAPE.RECTANGLE)
    paras = []
    if tag:
        paras.append((tag, 11, True, stroke))
    paras.append((title, title_size, True, NAVY))
    for b in body:
        paras.append((b, body_size, False, SLATE, 4))
    text(slide, x + 0.25, y + 0.15, w - 0.4, h - 0.25, paras)


def new_slide(title, kicker=None, notes=None):
    s = prs.slides.add_slide(BLANK)
    page[0] += 1
    rect(s, 0, 0, SW, 0.12, INDIGO[0], shape=MSO_SHAPE.RECTANGLE)
    if kicker:
        text(s, 0.6, 0.32, 10, 0.35, [(kicker, 13, True, INDIGO[0])])
    text(s, 0.6, 0.6, 12.2, 0.8, [(title, 30, True, NAVY)])
    s.shapes.add_connector(1, Inches(0.6), Inches(1.42), Inches(SW - 0.6), Inches(1.42)).line.color.rgb = LINE
    text(s, 0.6, SH - 0.42, 8, 0.3, [("AXIOM — 証拠駆動AIソフトウェア開発基盤", 10, False, MUTED)])
    text(s, SW - 1.6, SH - 0.42, 1.0, 0.3, [(str(page[0]), 10, False, MUTED)], align=PP_ALIGN.RIGHT)
    if notes:
        s.notes_slide.notes_text_frame.text = notes
    return s


def message_bar(s, y, msg, color=INDIGO):
    rect(s, 0.6, y, SW - 1.2, 0.72, color[1], color[0], radius=0.12)
    text(s, 0.85, y, SW - 1.7, 0.72, [(msg, 18, True, NAVY)], anchor=MSO_ANCHOR.MIDDLE, align=PP_ALIGN.CENTER)


# ---------------------------------------------------------------- 1 title
s = prs.slides.add_slide(BLANK)
page[0] += 1
rect(s, 0, 0, SW, SH, NAVY, shape=MSO_SHAPE.RECTANGLE)
rect(s, 0.8, 2.05, 0.12, 2.1, RGBColor(0x22, 0xD3, 0xEE), shape=MSO_SHAPE.RECTANGLE)
text(s, 1.15, 1.95, 11.5, 0.6, [("証拠駆動AIソフトウェア開発基盤", 26, False, RGBColor(0xCB, 0xD5, 0xE1))])
text(s, 1.15, 2.55, 11.5, 1.0, [("AXIOM の検討", 48, True, WHITE)])
text(s, 1.15, 3.55, 11.5, 0.6, [("Specify intent. Constrain behavior. Verify with evidence.", 20, False, RGBColor(0x67, 0xE8, 0xF9))])
text(s, 1.15, 5.3, 11, 0.5, [("日野 翔天", 22, True, WHITE)])
text(s, 1.15, 5.85, 11, 0.4, [("AIの「できました」を信じずに、証拠でマージする開発基盤", 15, False, RGBColor(0x94, 0xA3, 0xB8))])
s.notes_slide.notes_text_frame.text = (
    "AIエージェントにソフトウェア開発をどこまで任せられるか、という問いに対して、"
    "『AIを信用しない』ことを仕組みにした開発基盤 AXIOM を作っています。今日はその設計と、実際に動かして見えてきたことを紹介し、議論したいと思います。"
)

# ---------------------------------------------------------------- 2 background
s = new_slide("AIがコードを書くと、人間が詰まる", "背景・問題意識", notes=(
    "AIはコードを書くのは速いが、『できました』という自己申告は信用できない。"
    "結局人間がレビューと承認をすることになり、人間がボトルネックになる。"
    "しかも型やテストのように機械で判定できる条件まで人間が目で確認している。"
    "さらに、事前の計画や仕様は実装中に分かった事実で古くなる。計画は仮説であって証明ではない。"
))
w = (SW - 1.2 - 0.6) / 3
items = [
    (ROSE, "AIの「完了宣言」は信用できない", ["テストを弱める、確認を省く、", "それでも「できました」と言う", "自己評価は証拠にならない"]),
    (ORANGE, "人間のレビュー・承認が律速", ["AIが速く書くほど、", "人間の確認待ちが積み上がる", "機械で判定できる条件まで人が見ている"]),
    (GRAY, "計画は実装中に古くなる", ["事前の仕様・計画が正しいとは限らない", "コードの変更は設計の変更でもある", "計画は仮説であって証明ではない"]),
]
for i, (c, t, b) in enumerate(items):
    card(s, 0.6 + i * (w + 0.3), 1.8, w, 3.2, c, t, b, title_size=19, body_size=15)
message_bar(s, 5.45, "問い：人間の承認を「事前に決めたポリシー ＋ 機械的な検証」に置き換えられないか？")

# ---------------------------------------------------------------- 3 what is axiom
s = new_slide("AXIOM：証拠でマージを決める自律開発基盤", "AXIOM とは", notes=(
    "人間はゴールと制約だけを渡す。実装、検証、失敗、再試行、マージ、障害復旧はシステムが自律で進め、検証できる成果物と証拠を返す。"
    "柱は3つ。Intentはチケットに残す目的・制約・成功条件。Behaviorは受け入れテストや型などの実行可能な契約。Evidenceは検証したコミットSHAに結び付いた観測結果。"
    "マルチエージェントや自動化そのものが目的ではなく、人間の承認を通常工程のボトルネックにしないことが目的。"
))
rect(s, 0.6, 1.7, SW - 1.2, 1.0, BG, LINE, radius=0.12)
text(s, 0.8, 1.7, SW - 1.6, 1.0, [[("人間は ", 20, False, SLATE), ("ゴールと制約", 20, True, INDIGO[0]), ("を渡すだけ。実装・検証・失敗・再試行・マージ・障害復旧は自律で進み、", 20, False, SLATE)],
                                    [("検証可能な成果物と", 20, False, SLATE), ("証拠", 20, True, VIOLET[0]), ("を返す。", 20, False, SLATE)]],
     anchor=MSO_ANCHOR.MIDDLE, align=PP_ALIGN.CENTER)
w = (SW - 1.2 - 0.6) / 3
pillars = [
    (CYAN, "Intent（意図）", "SDD から", ["目的・制約・成功条件を", "チケットに書き残す", "仕様は手順ではなくゴール条件"]),
    (GREEN, "Behavior（振る舞い）", "BDD から", ["観測できる結果を", "実行可能な契約で表す", "受け入れテスト・型・スキーマ・不変条件"]),
    (VIOLET, "Evidence（証拠）", "独立検証", ["ビルドとテストの結果を", "検証したコミット SHA に結び付ける", "証拠がなければ完了と認めない"]),
]
for i, (c, t, tag, b) in enumerate(pillars):
    card(s, 0.6 + i * (w + 0.3), 3.0, w, 2.55, c, t, b, title_size=21, body_size=15, tag=tag)
text(s, 0.6, 5.8, SW - 1.2, 0.9, [
    ("目的ではないもの：マルチエージェントの仕組みや、LLMによる工程の自動化そのもの", 14, False, MUTED),
    ("目的：人間の判断・承認を、通常の開発工程のボトルネックにしないこと", 14, True, SLATE, 4),
], align=PP_ALIGN.CENTER)

# ---------------------------------------------------------------- 4 principles
s = new_slide("設計原則：判断はなるべく決定論的な機構へ", "開発思想", notes=(
    "AXIOMの原則の中心は Determinism over Judgment。繰り返す判断はAIでなくコードとポリシーに移す。"
    "右はLauren Tanの決定論的エンジニアリングの考え方で、上から順に、より決定論的な機構で問題を解き、AIの判断は最後の手段にする。"
    "ただし無条件に全部入れるのではなく、実際に起きた失敗に対して効果を測って採用する。"
))
principles = [
    ("Determinism over Judgment", "繰り返す判断はAIでなくコードとポリシーへ"),
    ("Evidence over Confidence", "「自信がある」より独立した観測"),
    ("Policy over Approval", "承認条件は実行前にポリシーとして決める"),
    ("Prototype over Planning", "設計の疑問は小さな試作で確かめる"),
    ("Autonomy by Default", "権限の範囲内なら逐次承認なしで進む"),
    ("Non-blocking Escalation", "行き詰まった作業は別タスクに隔離し、全体を止めない"),
]
y = 1.7
for en, ja in principles:
    rect(s, 0.6, y, 6.3, 0.74, BG, LINE, radius=0.12)
    text(s, 0.8, y + 0.04, 6.0, 0.7, [(en, 15, True, INDIGO[0]), (ja, 14, False, SLATE)], anchor=MSO_ANCHOR.MIDDLE)
    y += 0.84
ladder = ["1 コードベースの構造（型・不正な状態を作れない設計）", "2 静的解析（型検査・lint・依存制約）", "3 テスト（E2E・property-based・mutation …）",
          "4 形式手法（モデル検査・不変条件）", "5 実行時検証（assertion・observability）", "6 フィードバックループ（CI gate・隔離実行）", "7 AIエージェントの判断"]
text(s, 7.3, 1.62, 5.5, 0.4, [("決定論の梯子（上で解けないものだけ下へ）", 15, True, NAVY)])
y = 2.1
for i, l in enumerate(ladder):
    shade = 0.55 + i * 0.065
    width = 5.45 - i * 0.18
    fill = RGBColor(int(0x05 + (0xE1 - 0x05) * i / 6), int(0x96 + (0x1D - 0x96) * i / 6), int(0x69 + (0x48 - 0x69) * i / 6))
    rect(s, 7.3, y, width, 0.56, fill, radius=0.15)
    text(s, 7.45, y, width - 0.2, 0.56, [(l, 13.5, True, WHITE)], anchor=MSO_ANCHOR.MIDDLE)
    y += 0.64
text(s, 7.3, y + 0.05, 5.5, 0.5, [("↑ 決定論的　　　↓ 判断（効果は evals で測る）", 12, False, MUTED)])

# ---------------------------------------------------------------- 5 architecture
s = new_slide("アーキテクチャ", "仕組み", notes=(
    "左が人間とHermes、中央のオレンジが候補側、右の緑が信頼側。"
    "HermesがLinearにチケットを起票し、受け入れテストと検証ポリシーは候補から見えない保護領域に置く。"
    "Symphonyがチケットごとに Codex を起動し、隔離ワークスペースで実装、pushだけできる。"
    "独立検証器が隔離環境で保護テストを実行し、結果をSHAに結び付けた証拠にする。Evidence Gateだけがマージ用トークンを持ち、SHA指定でマージする。"
    "不合格なら赤点線のように失敗をフィードバックして再試行。Watcherがすべてのイベントを追記専用の台帳に記録する。"
    "DBが必要な検証では、検証のたびに使い捨てのMySQLを外部と通信できない内部ネットワークに立てる。"
    "下段が今回つないだ配信の経路。台帳で確定したマージを自動でビルドしてOKDに配信し、利用者の操作を再現するE2Eで確かめ、失敗したら直前の版に戻す。"
))
s.shapes.add_picture(str(ROOT / "axiom-architecture.png"), Inches(0.9), Inches(1.5), height=Inches(5.55))

# ---------------------------------------------------------------- 6 flow
s = new_slide("1チケットの流れ", "仕組み", notes=(
    "1件のチケットの流れ。ポイントは、プロセスやAIセッションは使い捨てで、状態と証拠だけを永続化すること。"
    "再起動や障害があっても台帳から復旧できる。実績では着手からマージまで中央値5.7分。"
    "マージ後は実行環境に自動配信し、利用者の操作を再現するE2Eで確かめる。マージ前の検証に通っても実環境で壊れることがあるため、別の段階として置いている。"
))
steps = [
    (INDIGO, "ゴールを伝える", "人間 → Hermes"),
    (CYAN, "チケット起票", "目的・制約・受け入れ条件"),
    (GREEN, "テストを保護", "候補から読めない場所へ"),
    (ORANGE, "Codex が実装", "チケットごとの隔離環境"),
    (GREEN, "独立検証", "隔離環境で保護テスト実行"),
    (VIOLET, "証拠を記録", "コミット SHA に結び付け"),
    (GREEN, "SHA 照合でマージ", "Evidence Gate の bot のみ"),
    (CYAN, "配信して E2E", "失敗なら直前の版に自動復元"),
]
cw, ch, gap = 2.75, 1.55, 0.37
for i, (c, t, sub) in enumerate(steps):
    row, col = divmod(i, 4)
    x = 0.6 + col * (cw + gap)
    y = 1.85 + row * 2.25
    rect(s, x, y, cw, ch, c[1], c[0], radius=0.1)
    circ = rect(s, x + 0.15, y + 0.17, 0.5, 0.5, c[0], shape=MSO_SHAPE.OVAL)
    text(s, x + 0.15, y + 0.17, 0.5, 0.5, [(str(i + 1), 16, True, WHITE)], anchor=MSO_ANCHOR.MIDDLE, align=PP_ALIGN.CENTER, margin=0)
    text(s, x + 0.75, y + 0.12, cw - 0.85, 0.6, [(t, 17, True, NAVY)], anchor=MSO_ANCHOR.MIDDLE)
    text(s, x + 0.2, y + 0.82, cw - 0.35, 0.6, [(sub, 13.5, False, SLATE)])
    if col < 3:
        a = s.shapes.add_shape(MSO_SHAPE.RIGHT_ARROW, Inches(x + cw + 0.06), Inches(y + ch / 2 - 0.13), Inches(gap - 0.12), Inches(0.26))
        a.fill.solid(); a.fill.fore_color.rgb = RGBColor(0x94, 0xA3, 0xB8); a.line.fill.background()
rect(s, 0.6 + 1 * (cw + gap), 3.47, 2 * cw + gap, 0.5, ROSE[1], ROSE[0], radius=0.3)
text(s, 0.6 + 1 * (cw + gap), 3.47, 2 * cw + gap, 0.5, [("⟲ 不合格なら失敗内容を返して自律再試行（予算内）", 13.5, True, ROSE[0])], anchor=MSO_ANCHOR.MIDDLE, align=PP_ALIGN.CENTER)
message_bar(s, 6.05, "プロセスとAIセッションは使い捨て。開発状態と証拠だけを永続化する")

# ---------------------------------------------------------------- 7 trust boundary
s = new_slide("信頼境界：作る側と判定する側の権限を分ける", "一番のポイント", notes=(
    "AIを信用しないことを仕組みで実現している。実装AIはマージ用トークンも検証ポリシーも受け入れテストも読めない。"
    "push用トークンは API の読み取り権限もない。mainは保護され、マージできるのはEvidence Gateのbotだけ。"
    "境界ゲートが設定の指紋とprobe結果を記録し、変わっていたらSymphonyを起動させない。"
    "人間の組織でいう開発と品質保証の職務分離を、AIエージェントに適用したもの。"
))
colw = (SW - 1.2 - 0.4) / 2
rect(s, 0.6, 1.7, colw, 4.1, ORANGE[1], ORANGE[0], radius=0.05)
text(s, 0.85, 1.8, colw - 0.4, 0.5, [("候補側（Codex・候補コード）", 19, True, ORANGE[0])])
text(s, 0.85, 2.35, colw - 0.4, 3.4, [
    ("できること", 14, True, NAVY),
    ("・チケットのワークスペースでの実装", 15, False, SLATE, 3),
    ("・作業ブランチへの push（実装者トークン）", 15, False, SLATE, 3),
    ("できないこと", 14, True, NAVY, 14),
    ("× マージ用トークン・認証情報を読む", 15, False, SLATE, 3),
    ("× 受け入れテスト・検証ポリシーを読む／書く", 15, False, SLATE, 3),
    ("× main への push、自分の権限の変更", 15, False, SLATE, 3),
    ("× ワークスペースから Codex の設定を注入", 15, False, SLATE, 3),
])
x2 = 0.6 + colw + 0.4
rect(s, x2, 1.7, colw, 4.1, GREEN[1], GREEN[0], radius=0.05)
text(s, x2 + 0.25, 1.8, colw - 0.4, 0.5, [("信頼側（検証器・Gate・Watcher）", 19, True, GREEN[0])])
text(s, x2 + 0.25, 2.35, colw - 0.4, 3.4, [
    ("独立検証器", 15, True, NAVY),
    ("通信なしの隔離環境で保護テストを実行（DB は使い捨て MySQL）", 14, False, SLATE, 2),
    ("Evidence Gate", 15, True, NAVY, 6),
    ("マージ用トークンを持つ唯一の主体。検証済み SHA = マージ SHA を要求", 14, False, SLATE, 2),
    ("境界ゲート", 15, True, NAVY, 6),
    ("設定の指紋＋sandbox probe を毎時確認。変わったら Symphony を起動させない", 14, False, SLATE, 2),
    ("journal", 15, True, NAVY, 6),
    ("追記のみのイベント台帳。世代・起動予算・観測を再起動後も保持", 14, False, SLATE, 2),
])
message_bar(s, 6.05, "人間の組織の「開発と品質保証の職務分離」を、AIエージェントに適用する", GREEN)

# ---------------------------------------------------------------- 8 resilience
s = new_slide("止まらない・暴走しない：再試行・停止条件・障害復旧", "運用の仕組み", notes=(
    "自律で回すには、壊れても止まらないことと、暴走しないことの両方が必要。"
    "停止条件はコードとポリシーで決めてある。Experiment 08では、実行中に5種類の故障を注入し、5件とも人間の判断なしに検証済みSHAのマージまで回復した。"
    "VM再起動後のWatcherとSymphonyの起動だけはHermesが行った（起動枠の回復前に何かが動かないよう、意図的に自動起動を切っている）。"
    "Codexの利用上限に達したときは自動で一時停止し、解除時刻に自動で再開する。本番で人の介入なしに動いた。"
))
lw = 5.3
rect(s, 0.6, 1.7, lw, 4.95, BG, LINE, radius=0.05)
text(s, 0.85, 1.8, lw - 0.4, 4.8, [
    ("自動的な停止条件", 18, True, NAVY),
    ("同じ原因の失敗が2回続いたら", 14, True, ROSE[0], 10), ("その系列を止め、原因を分類して記録", 14, False, SLATE),
    ("再試行はタスクの世代ごとの予算まで", 14, True, ROSE[0], 10), ("超えたら別タスクとして隔離（人間を待たない）", 14, False, SLATE),
    ("独立レビューが同じ範囲で3回不合格なら", 14, True, ROSE[0], 10), ("設計を見直す（Prototype に戻る）", 14, False, SLATE),
    ("Codex の利用上限に達したら", 14, True, ROSE[0], 10), ("自動で一時停止し、解除時刻に自動で再開", 14, False, SLATE),
    ("（本番で2回動作。うち1回は介入なしで再開）", 12, False, MUTED),
])
x2 = 0.6 + lw + 0.35
tw = SW - 0.6 - x2
text(s, x2, 1.7, tw, 0.45, [("Experiment 08：実行中に故障を注入", 18, True, NAVY)])
faults = [
    ("Watcher 停止（60秒）", "再開後に merge intent を記録"),
    ("Codex を SIGKILL", "約10秒で起動枠を自動解放 → 再実行"),
    ("GitLab 停止（180秒）", "到達不能を記録 → 復帰後に検証合格"),
    ("Symphony 停止・再起動", "プロセス終了を根拠に解放 → 再実行"),
    ("VM 再起動", "新しい boot で自動解放 → 再実行 → マージ"),
]
y = 2.2
for f, r in faults:
    rect(s, x2, y, tw, 0.66, WHITE, LINE, radius=0.12)
    text(s, x2 + 0.15, y, 2.9, 0.66, [(f, 14.5, True, ORANGE[0])], anchor=MSO_ANCHOR.MIDDLE)
    text(s, x2 + 3.05, y, tw - 3.6, 0.66, [(r, 13.5, False, SLATE)], anchor=MSO_ANCHOR.MIDDLE)
    text(s, x2 + tw - 0.5, y, 0.4, 0.66, [("✓", 18, True, GREEN[0])], anchor=MSO_ANCHOR.MIDDLE)
    y += 0.76
text(s, x2, y + 0.02, tw, 0.7, [("5件とも人間の判断なしに、検証済み SHA のマージまで回復", 14, True, GREEN[0]),
                                 ("判定は journal から決定論的に算出。基準は実験中に変更しない", 12, False, MUTED)])

# ---------------------------------------------------------------- 9 results
s = new_slide("実績：86タスク、8割が人の手を介さずに完了", "結果（2026-12-30 時点）", notes=(
    "数値はjournalからスクリプトで決定論的に算出したもの。86タスクのうち77件がマージまで到達、70件は人の介入なしで完了。"
    "検証に失敗した4件はすべて自律的に直してマージした。着手からマージまで中央値5.7分。証拠なしでマージされたものはゼロ。"
    "ただしタスクは小さめで、自己改善のタスクが中心。誤って合格する率とトークン消費はまだ測れていない。"
))
metrics = [
    ("86", "管理したタスク", INDIGO),
    ("89.5%", "マージ到達（77件）", GREEN),
    ("81.4%", "人の手を介さず完了（70件）", GREEN),
    ("4 / 4", "検証失敗から自律復旧", VIOLET),
    ("5.7 分", "着手→マージ 中央値（p90 9.2分）", CYAN),
    ("0 件", "証拠なしのマージ", ROSE),
]
mw, mh = (SW - 1.2 - 0.6) / 3, 1.75
for i, (v, l, c) in enumerate(metrics):
    row, col = divmod(i, 3)
    x = 0.6 + col * (mw + 0.3)
    y = 1.7 + row * (mh + 0.25)
    rect(s, x, y, mw, mh, c[1], c[0], radius=0.08)
    text(s, x, y + 0.12, mw, 1.0, [(v, 40, True, c[0])], anchor=MSO_ANCHOR.MIDDLE, align=PP_ALIGN.CENTER)
    text(s, x, y + 1.1, mw, 0.5, [(l, 15, True, SLATE)], align=PP_ALIGN.CENTER)
rect(s, 0.6, 5.85, SW - 1.2, 1.05, BG, LINE, radius=0.1)
text(s, 0.85, 5.9, SW - 1.7, 1.0, [
    ("限界：タスクは小さめで自己改善が中心／人間の介入は12回／誤った合格の率・トークン消費・ゲート外のマージは未計測", 13.5, False, SLATE),
    ("算出：scripts/metrics/journal-metrics.mjs（journal から決定論的に算出。誤った不合格のタスク4件は復旧率の分母から除外）", 12, False, MUTED, 4),
], anchor=MSO_ANCHOR.MIDDLE)

# ---------------------------------------------------------------- 10 self improvement
s = new_slide("AXIOM が AXIOM を改善する", "実プロジェクトと自己改善", notes=(
    "Experiment 09では、実際のアプリとしてAXIOMのダッシュボードをAXIOMのチケットで開発し、OKDに公開した。公開した版の/healthzが返すSHAがマージされたSHAと一致することを確かめている。"
    "Experiment 10では、AXIOM自身の改善チケットをAXIOMが実装し、lab GitLabで証拠に基づいてマージした。その後、候補を実行しない独立レビューと隔離環境の全検査を経て共有mainに統合している。"
    "ただし、自己改善でも境界ゲートや検証ポリシー、受け入れテスト、自分の権限は変えさせない。"
))
colw = (SW - 1.2 - 0.4) / 2
card(s, 0.6, 1.7, colw, 3.6, CYAN, "Experiment 09：実アプリへの適用", [
    "AXIOM の状況ダッシュボードを、AXIOM のチケットで開発",
    "部品（検証・描画・HTTPサーバー）は候補側、データ生成とデプロイは信頼側",
    "OKD に公開。/healthz の SHA ＝ マージされた SHA を確認",
], title_size=19, body_size=14.5, tag="人工的な単一関数では見えない問題を探す")
card(s, 0.6 + colw + 0.4, 1.7, colw, 3.6, VIOLET, "Experiment 10：自己改善", [
    "AXIOM 自身の改善チケット（AXL-41〜77）を AXIOM が実装",
    "大半が初回の検証で合格し、lab で証拠に基づきマージ",
    "さらに独立レビュー＋隔離環境の全検査を経て共有 main に統合（MR経由）",
], title_size=19, body_size=14.5, tag="開発基盤が自分の開発基盤を直す")
message_bar(s, 5.6, "ただし自己改善でも、境界ゲート・検証ポリシー・受け入れテスト・自分の権限は変更させない", ROSE)

# ---------------------------------------------------------------- demo 1: setup
s = new_slide("デモ：旧基盤で作った実アプリを AXIOM で作り直す", "デモ（Experiment 12）", notes=(
    "agenbaは研究室で使っている実アプリで、以前作った開発基盤Orchestrators（Symphony＋Slack、人間がレビューしてマージ）で開発した。"
    "その過去のチケットを、当時のコミットに戻したコピー上で、元のチケット本文のままAXIOMに渡して作り直し、旧基盤と比べた。"
    "マージされた版は自動でOKDの別名のコピーagenba-axiomに配信し、利用者の操作を再現するE2Eで確かめ、失敗したら直前の版に戻す。"
    "本番のDBや秘密情報は使わない。OKDにはデータ領域を置かず、DBはVM側のMySQLを使う。画面は録画で見せる。"
))
colw = (SW - 1.2 - 0.4) / 2
card(s, 0.6, 1.7, colw, 3.75, GRAY, "旧基盤：Orchestrators", [
    "Symphony ＋ Slack で実装エージェントを回す",
    "人間がレビューしてマージ",
    "CI に DB がなく、DB テストは自動でスキップ",
    "不具合は、人がリリース後に気づいて後追いで直す",
], title_size=19, body_size=15, tag="agenba を開発した基盤")
card(s, 0.6 + colw + 0.4, 1.7, colw, 3.75, INDIGO, "AXIOM での再現", [
    "lab のコピーを当時のコミットに戻す",
    "元のチケット本文をそのまま渡す（＋変更してよいファイル）",
    "保護された受け入れテストで合否を判定（DB は使い捨て MySQL）",
    "マージ版を OKD の agenba-axiom に自動配信 → 実行時 E2E → 失敗なら復元",
], title_size=19, body_size=15, tag="同じチケットを AXIOM に渡す")
message_bar(s, 5.75, "比べるもの：人の介入・リードタイム・後追いの修正・完了の根拠")

# ---------------------------------------------------------------- demo 2: results
s = new_slide("3件の再現：実行時 E2E と使い捨て DB が効いた", "デモの結果", notes=(
    "HIN-35は新規登録後のリダイレクトの不具合。AXIOMは初回の検証で合格したが、自動配信後のE2Eが失敗して直前の版に戻った。旧基盤でもリリース後40分で人が気づきHIN-36として直したのと同じ残りのバグ。"
    "HermesがE2Eの証拠から追加チケットを書き、AXIOMが直して配信、E2Eも通った。着手から配信完了まで約18分（追加チケットを書いた約10分を含む）。旧基盤では約62分。"
    "HIN-65はDBのマイグレーションの冪等性。旧基盤ではCIでDBテストがスキップされ、バグは2日半気づかれなかった。AXIOMでは使い捨てMySQLでapi.test.tsを全件実行して合格、約3分でマージ。"
    "HIN-69は共有トークンAPIの機能追加。旧基盤では実装6分＋人のレビュー待ち8分の約14分、AXIOMは実装3.5分＋検証30秒の約4分。当時の実装も受け入れテストを全部通るので、こちらは同じ品質のものを証拠つきで早く出せた例。"
))
cases = [
    (ROSE, "HIN-35 新規登録のリダイレクト", "実行時 E2E が残りのバグを検出",
     ["旧：マージ40分後に人が気づき後追いで修正（計62分）",
      "AXIOM：初回合格 → 配信 → E2E 失敗 → 自動復元",
      "→ E2E の証拠から追加チケット → 合格・配信（計18分）"]),
    (VIOLET, "HIN-65 DB マイグレーション", "使い捨て MySQL で DB テストを実行",
     ["旧：CI で DB テストがスキップされ、2日半気づかれず",
      "AXIOM：実 MySQL で api.test.ts 20件を含め 4/4",
      "約3分でマージ、作りかけの DB でも E2E が通る"]),
    (CYAN, "HIN-69 共有トークン API", "レビュー待ちを証拠に置き換え",
     ["旧：実装6分 ＋ 人のレビュー待ち8分 ＝ 約14分",
      "AXIOM：実装3.5分 ＋ 検証30秒 ＝ 約4分",
      "当時の実装も 5/5：同じ品質を証拠つきで"]),
]
w = (SW - 1.2 - 0.6) / 3
for i, (c, t, tag, b) in enumerate(cases):
    card(s, 0.6 + i * (w + 0.3), 1.7, w, 3.75, c, t, b, title_size=18, body_size=14, tag=tag)
message_bar(s, 5.75, "3件とも初回の検証で合格しマージ。マージ判定と実行時 E2E は別の段階として要る")

# ---------------------------------------------------------------- demo 3: lessons
s = new_slide("デモから分かったこと（と、割り引くべき点）", "デモの考察", notes=(
    "早くなった主因は、人のレビュー待ちが、実行の証拠に置き換わったこと。実装そのものの速さの差は小さい。"
    "一方で、受け入れテストとE2Eは私（Hermes）が過去の経緯を知ったうえで書いた。変更してよいファイルも指定しているので条件はAXIOMに有利。"
    "テストを書く手間は消えたのではなく、チケットを書く側に移った。"
    "また、E2Eのテスト用データが文字化けして、正しい版を誤って戻したことがあった。安全側には倒れたが、E2E自体も間違える。"
))
colw = (SW - 1.2 - 0.4) / 2
card(s, 0.6, 1.7, colw, 3.9, GREEN, "分かったこと", [
    "人のレビュー待ちが、実行の証拠に置き換わる",
    "マージ前の検証に通っても実環境で壊れる → 配信後の E2E と自動復元が要る",
    "DB を使うテストも、使い捨て MySQL なら隔離したまま実行できる",
    "E2E の証拠から、次のチケットを書ける",
], title_size=19, body_size=14.5)
card(s, 0.6 + colw + 0.4, 1.7, colw, 3.9, ORANGE, "割り引くべき点", [
    "受け入れテスト・E2E は経緯を知ったうえで Hermes が書いた",
    "変更してよいファイルを指定（旧基盤より有利な条件）",
    "テストを書く手間はチケットを書く側に移っただけ",
    "E2E のテスト用データの文字化けで、正しい版を誤って復元した",
    "各1件の比較で、ばらつきは不明",
], title_size=19, body_size=14.5)
message_bar(s, 5.95, "論点：受け入れテストと E2E を書く手間・正しさを、どう扱うか", ORANGE)

# ---------------------------------------------------------------- 11 findings
s = new_slide("見えてきた課題：検証器は誰が検証するのか", "議論したいこと", notes=(
    "F4: テストを候補と同じプロセスで動かすと、候補コードがprocess.exitなどで合格を偽装できる。今はレビュー規則で対処していて、仕組みでの強制はまだ。"
    "F9: 検証器のバグで、正しい実装が誤って不合格になり、自律リトライの上限を使い切った。検証する側も間違える。"
    "そして測れていないものがある。正しくないコードが合格してしまう率は、ミューテーションテストや再検証が必要。"
))
w = (SW - 1.2 - 0.6) / 3
finds = [
    (ROSE, "F4：わざとの偽装に弱い", "検証器の頑健性", ["テストを候補と同じプロセスで実行すると、", "process.exit 等で「合格」を偽装できる", "→ 今はレビュー規則で対処。仕組みでの強制は未実装"]),
    (ORANGE, "F9：検証器のバグ", "誤った不合格", ["正しい実装が誤って落とされ、", "自律リトライの上限を使い切った", "E2E も誤って正しい版を復元した", "→「検証する側も間違える」"]),
    (GRAY, "まだ測れていないもの", "評価の限界", ["正しくないコードが合格する率", "（再検証・ミューテーションが必要）", "トークン消費、ゲート外のマージ"]),
]
for i, (c, t, tag, b) in enumerate(finds):
    card(s, 0.6 + i * (w + 0.3), 1.7, w, 3.5, c, t, b, title_size=19, body_size=14.5, tag=tag)
message_bar(s, 5.55, "「AIを疑う」仕組みを作ると、次は「検証器をどう信用するか」が問題になる", ROSE)

# ---------------------------------------------------------------- 12 humans & hermes
s = new_slide("人間はどこに残るのか", "人・Hermes・AXIOM の役割", notes=(
    "Hermesは対話・運用エージェントで、人間からゴールを聞き、仕様を詰め、受け入れテスト付きのチケットに落とし、統合や運用をする。"
    "私は Hermes も含めて AXIOM だと考えている。"
    "人間に残るのは4つの例外だけ。目的が曖昧なとき、認証が必要なとき、権限や信頼境界を変えるとき、取り返しのつかない操作をするとき。この線引きが妥当かを議論したい。"
))
colw = (SW - 1.2 - 0.4) / 2
card(s, 0.6, 1.7, colw, 3.9, INDIGO, "Hermes（対話・運用エージェント）", [
    "ゴールを聞いて仕様を詰める（不明点は質問する）",
    "目的・制約・受け入れテストを持つチケットに設計",
    "結果の独立レビュー・共有 main への統合",
    "状態の監視・停止条件の適用・記録の更新",
    "→ Hermes も含めて AXIOM と捉える",
], title_size=19, body_size=15)
x2 = 0.6 + colw + 0.4
card(s, x2, 1.7, colw, 3.9, GRAY, "人間に残すのは4つの例外だけ", [
    "① 目的が曖昧で合理的に決められないとき",
    "② 認証が必要なとき",
    "③ 権限・信頼境界を変えるとき",
    "④ 重大で取り返しのつかない操作のとき",
    "定常的な監視・承認は求めない",
], title_size=19, body_size=15)
message_bar(s, 5.95, "論点：この線引きは妥当か？ 受け入れテストを書く Hermes 自身の正しさは誰が保証するか？")

# ---------------------------------------------------------------- 13 future & discussion
s = new_slide("今後と、議論したいこと", "まとめ", notes=(
    "実行時の検証とOKDへの配信はつながった。今後は、受け入れテストとE2Eを書く手間を減らしその正しさを確かめること、検証器とE2Eの頑健性、スキルの効果の統制評価、Hermesによる仕様の詰めの強化。"
    "議論したいのは右の3点です。"
))
colw = (SW - 1.2 - 0.4) / 2
text(s, 0.6, 1.65, colw, 0.45, [("今後", 20, True, NAVY)])
future = [
    "受け入れテスト・E2E を書く手間の削減と、その正しさの確認",
    "検証器・E2E の頑健性（プロセス分離・偽装対策・陽性対照）",
    "スキル（pstack 等）の効果を統制条件の evals で評価",
    "Hermes による目的探索と仕様の詰めの強化",
    "より大きく、外部の実プロジェクトでの評価",
]
y = 2.2
for f in future:
    rect(s, 0.6, y, colw, 0.62, BG, LINE, radius=0.15)
    text(s, 0.8, y, colw - 0.3, 0.62, [(f, 15, False, SLATE)], anchor=MSO_ANCHOR.MIDDLE)
    y += 0.72
x2 = 0.6 + colw + 0.4
text(s, x2, 1.65, colw, 0.45, [("議論したいこと", 20, True, NAVY)])
qs = [
    ("検証器を誰が検証するか", "AIを疑う仕組みの、信頼の根はどこに置くべきか"),
    ("人間の承認はどこまで無くせるか", "ポリシー化できない判断は何か"),
    ("「証拠」は十分か", "テストが通る ≠ 正しい。何を測れば信頼できるか"),
]
y = 2.2
for q, d in qs:
    rect(s, x2, y, colw, 1.12, INDIGO[1], INDIGO[0], radius=0.1)
    text(s, x2 + 0.2, y + 0.05, colw - 0.4, 1.0, [(q, 17, True, NAVY), (d, 14, False, SLATE, 4)], anchor=MSO_ANCHOR.MIDDLE)
    y += 1.24
text(s, 0.6, 6.15, SW - 1.2, 0.6, [("Specify intent. Constrain behavior. Verify with evidence.", 20, True, INDIGO[0])], align=PP_ALIGN.CENTER)

out = ROOT / "axiom-presentation.pptx"
prs.save(out)
print(out, page[0], "slides")
