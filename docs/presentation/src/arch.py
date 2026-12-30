#!/usr/bin/env python3
"""Generate the AXIOM architecture diagram (SVG, 16:9, light theme). v2: delivery + runtime E2E + per-run MySQL."""
from pathlib import Path
from xml.sax.saxutils import escape

W, H = 1600, 900
FONT = "'Noto Sans CJK JP','Noto Sans JP','Hiragino Sans','Yu Gothic',sans-serif"

C = {
    "human": ("#eef2ff", "#4f46e5"),
    "intent": ("#ecfeff", "#0891b2"),
    "untrusted": ("#fff7ed", "#ea580c"),
    "trusted": ("#ecfdf5", "#059669"),
    "evidence": ("#f5f3ff", "#7c3aed"),
    "ext": ("#f8fafc", "#64748b"),
    "runtime": ("#f0f9ff", "#0284c7"),
}

out = []


def add(s):
    out.append(s)


def lines_in(x, y, w, h, lines):
    total = sum(s * 1.35 for _, s, _, _ in lines)
    cy = y + h / 2 - total / 2
    for text, size, weight, color in lines:
        cy += size * 1.35
        add(f'<text x="{x + w / 2}" y="{cy - size * 0.3:.1f}" font-size="{size}" font-weight="{weight}" fill="{color}" text-anchor="middle">{escape(text)}</text>')


def box(x, y, w, h, kind, title, sub=None, sub2=None, dashed=False, title_size=19):
    fill, stroke = C[kind]
    dash = ' stroke-dasharray="6,4"' if dashed else ""
    add(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="{fill}" stroke="{stroke}" stroke-width="2"{dash}/>')
    lines = [(title, title_size, 700, "#0f172a")]
    if sub:
        lines.append((sub, 13.5, 400, "#334155"))
    if sub2:
        lines.append((sub2, 13.5, 400, "#334155"))
    lines_in(x, y, w, h, lines)


def zone(x, y, w, h, color, fill, label, sublabel):
    add(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="16" fill="{fill}" stroke="{color}" stroke-width="2.5" stroke-dasharray="10,6"/>')
    add(f'<text x="{x + 18}" y="{y + 24}" font-size="17" font-weight="700" fill="{color}">{escape(label)}</text>')
    add(f'<text x="{x + 18}" y="{y + 42}" font-size="12.5" fill="{color}">{escape(sublabel)}</text>')


def arrow(d, color="#334155", dashed=False, width=2.2, marker="arr"):
    dash = ' stroke-dasharray="7,5"' if dashed else ""
    add(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{width}"{dash} marker-end="url(#{marker})"/>')


def label(x, y, text, color="#1e293b", size=13, anchor="middle", bold=False):
    est = sum(1.0 if ord(ch) > 0x2E80 else 0.58 for ch in text) * size
    lx = {"middle": x - est / 2, "start": x, "end": x - est}[anchor]
    add(f'<rect x="{lx - 5:.1f}" y="{y - size - 1:.1f}" width="{est + 10:.1f}" height="{size + 8}" rx="4" fill="#ffffff" opacity="0.94"/>')
    fw = ' font-weight="700"' if bold else ""
    add(f'<text x="{x}" y="{y + 1}" font-size="{size}" fill="{color}" text-anchor="{anchor}"{fw}>{escape(text)}</text>')


add(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" font-family="{FONT}">')
add("""<defs>
<marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#334155"/></marker>
<marker id="arrR" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#e11d48"/></marker>
<marker id="arrG" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#059669"/></marker>
<marker id="arrB" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#0284c7"/></marker>
</defs>""")
add(f'<rect width="{W}" height="{H}" fill="#ffffff"/>')

add('<text x="40" y="52" font-size="30" font-weight="800" fill="#0f172a">AXIOM アーキテクチャ</text>')
add('<text x="372" y="52" font-size="16" fill="#475569">作る側（候補）と判定する側（信頼）を分け、SHA に結び付いた証拠でマージし、実行環境でも確かめる</text>')

zone(330, 116, 470, 476, "#ea580c", "#fffbf5", "候補側（信頼しない）", "認証情報・受け入れテスト・ポリシーを読めない")
zone(840, 116, 720, 476, "#059669", "#f7fdfa", "信頼側（判定とマージの権限）", "候補コードからは読めない・書けない")

# ---- arrows first (behind boxes) ----
arrow("M170,212 V262")
label(170, 243, "ゴール・制約")
arrow("M170,362 V432")
label(170, 403, "チケット起票")
arrow("M300,290 H310 V92 H1010 V172", color="#059669", marker="arrG")
label(560, 97, "受け入れテスト・検証ポリシーを保護領域に配置", color="#047857", bold=True)
arrow("M300,478 H322 V212 H382")
label(352, 202, "axiom:run", size=11)
arrow("M565,252 V292")
label(565, 277, "チケットごとに起動", size=12)
arrow("M565,382 V442")
# workspace -> GitLab (push only)
arrow("M748,497 H880")
label(812, 489, "push のみ", size=12.5, bold=True, color="#c2410c")
label(812, 519, "(実装者トークン)", size=11.5, color="#c2410c")
# GitLab -> verifier
arrow("M1010,452 V422")
label(1010, 442, "候補 SHA", size=12)
# tests -> verifier
arrow("M1010,252 V292")
# verifier -> evidence
arrow("M1140,342 H1230")
label(1185, 332, "合否", size=12)
# evidence -> gate
arrow("M1385,392 V452")
label(1385, 427, "SHA 照合", size=12)
# gate -> gitlab (merge)
arrow("M1230,497 H1142", color="#059669", marker="arrG", width=2.6)
label(1186, 489, "マージ", size=12.5, bold=True, color="#047857")
label(1186, 519, "SHA指定", size=11.5, color="#047857")
# verifier fail -> codex (retry)
arrow("M880,330 H750", color="#e11d48", dashed=True, marker="arrR")
label(815, 322, "不合格", size=12.5, bold=True, color="#be123c")
label(815, 352, "→ 再試行", size=11.5, color="#be123c")
# boundary gate -> symphony
arrow("M1385,172 V106 H782 V196 H750", color="#e11d48", marker="arrR")
label(1200, 111, "起動可否（設定の指紋＋probe、毎時）", size=12.5, color="#be123c")
# GitLab -> watcher (merge observation)
arrow("M900,542 V606 H480 V636")
label(690, 606, "マージを観測", size=12.5)
# linear <-> watcher
arrow("M240,522 V590 Q240,600 260,600 H360 V636")
label(300, 590, "状態同期", size=12)
# slack <- watcher
arrow("M300,700 H262")
label(281, 728, "通知", size=11.5)
# watcher -> journal
arrow("M620,690 H658")
label(639, 670, "追記", size=12)
# journal -> deploy (confirmed merges)
arrow("M900,690 H958", color="#0284c7", marker="arrB")
label(929, 621, "確定マージ", size=12, color="#0369a1")
# deploy -> OKD, OKD -> deploy (restore)
arrow("M1230,672 H1288", color="#0284c7", marker="arrB", width=2.4)
label(1259, 654, "配信", size=12, color="#0369a1", bold=True)
arrow("M1288,712 H1232", color="#e11d48", dashed=True, marker="arrR")
label(1259, 740, "復元", size=12, color="#be123c", bold=True)

# ---- boxes ----
box(40, 132, 260, 80, "human", "Human", "ゴールを与える／例外時のみ判断")
box(40, 262, 260, 100, "human", "Hermes", "対話・運用エージェント", "仕様の詰め・テスト設計・統合")
box(40, 432, 260, 90, "intent", "Linear", "Intent：目的・制約・受け入れ条件")

box(382, 172, 366, 80, "untrusted", "Symphony", "チケットを取得し実行を調停")
box(382, 292, 366, 90, "untrusted", "Codex App Server", "実装エージェント（使い捨てセッション）")
box(382, 442, 366, 100, "untrusted", "隔離ワークスペース", "チケットごとの候補コード", "権限プロファイルで秘密情報を遮断")

box(880, 172, 260, 80, "trusted", "保護された受け入れテスト", "Behavior：検証ポリシー")
box(1230, 172, 310, 80, "trusted", "境界ゲート", "信頼境界の設定を検査")
# verifier with an inner per-run MySQL chip
fill, stroke = C["trusted"]
add(f'<rect x="880" y="292" width="260" height="130" rx="10" fill="{fill}" stroke="{stroke}" stroke-width="2"/>')
lines_in(880, 296, 260, 70, [("独立検証器", 19, 700, "#0f172a"), ("rootless Podman・通信なし", 13.5, 400, "#334155"), ("テスト・型・lint・整形", 13.5, 400, "#334155")])
add('<rect x="896" y="372" width="228" height="40" rx="8" fill="#ffffff" stroke="#059669" stroke-width="1.6" stroke-dasharray="4,3"/>')
lines_in(896, 372, 228, 40, [("使い捨て MySQL（実行ごと）", 13, 700, "#047857"), ("内部ネットワークのみ", 11.5, 400, "#334155")])
box(1230, 292, 310, 100, "evidence", "SHA に結び付いた証拠", "Evidence：コミット・基底・", "ポリシー版・世代")
box(880, 452, 262, 90, "trusted", "GitLab（保護された main）", "直接 push 不可")
box(1230, 452, 310, 90, "trusted", "Evidence Gate", "マージ用トークンを持つ唯一の主体")

box(40, 660, 222, 80, "ext", "Slack", "進捗・異常の通知")
box(300, 640, 320, 100, "ext", "Watcher", "イベントの記録・照合・同期", "起動枠と再試行の予算を管理")
box(658, 640, 242, 100, "evidence", "SQLite journal", "追記のみのイベント台帳", "指標を決定論的に算出")
box(958, 630, 272, 120, "trusted", "自動配信＋実行時 E2E", "マージ版をビルドして配信し", "利用者の操作を自動で再現", title_size=17)
box(1288, 630, 272, 120, "runtime", "OKD（実行環境）", "agenba-axiom（別名のコピー）", "DB は VM 側の MySQL", title_size=18)

# legend
ly = 806
add(f'<rect x="40" y="{ly - 22}" width="1520" height="76" rx="10" fill="#f8fafc" stroke="#e2e8f0"/>')
items = [
    ("#4f46e5", "#eef2ff", "人と Hermes"),
    ("#0891b2", "#ecfeff", "Intent（意図）"),
    ("#ea580c", "#fff7ed", "候補側（信頼しない）"),
    ("#059669", "#ecfdf5", "信頼側（判定・マージ・配信）"),
    ("#7c3aed", "#f5f3ff", "Evidence（証拠）"),
    ("#0284c7", "#f0f9ff", "実行環境"),
]
x = 64
for stroke, fill, name in items:
    add(f'<rect x="{x}" y="{ly - 6}" width="22" height="16" rx="3" fill="{fill}" stroke="{stroke}" stroke-width="2"/>')
    add(f'<text x="{x + 30}" y="{ly + 7}" font-size="14" fill="#334155">{escape(name)}</text>')
    x += 250 if "配信" in name else 225
add(f'<line x1="64" y1="{ly + 32}" x2="104" y2="{ly + 32}" stroke="#e11d48" stroke-width="2.2" stroke-dasharray="7,5" marker-end="url(#arrR)"/>')
add(f'<text x="114" y="{ly + 37}" font-size="13.5" fill="#334155">検証不合格 → 失敗内容を返して自律再試行（世代ごとの予算内）／実行時 E2E 失敗 → 直前の版に自動で復元</text>')
add(f'<text x="1556" y="{H - 14}" font-size="12" fill="#94a3b8" text-anchor="end">AXIOM — Specify intent. Constrain behavior. Verify with evidence.</text>')

add("</svg>")
p = Path(__file__).resolve().parent.parent / "axiom-architecture.svg"
p.write_text("\n".join(out), encoding="utf-8")
print(p)
