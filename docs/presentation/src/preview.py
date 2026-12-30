#!/usr/bin/env python3
"""Rough preview renderer for python-pptx decks without LibreOffice: shapes -> SVG -> PNG (rsvg-convert).
Wraps text by estimated glyph widths (CJK 1em, others 0.56em); good enough to spot overflow."""
import base64, subprocess, sys
from pathlib import Path
from xml.sax.saxutils import escape
from pptx import Presentation
from pptx.util import Emu

src, outdir = Path(sys.argv[1]), Path(sys.argv[2])
outdir.mkdir(exist_ok=True)
prs = Presentation(src)
PX = 96 / 914400  # px per EMU
W, H = prs.slide_width * PX, prs.slide_height * PX
FONT = "'Noto Sans CJK JP','Noto Sans JP',sans-serif"


def cw(ch, size):
    return size * (1.0 if ord(ch) > 0x2E80 else 0.56)


def color(c, default="#000000"):
    try:
        return "#" + str(c.rgb)
    except Exception:
        return default


for n, slide in enumerate(prs.slides, 1):
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="{W:.0f}" height="{H:.0f}" font-family="{FONT}"><rect width="100%" height="100%" fill="#fff"/>']
    warn = []
    for sh in slide.shapes:
        x, y, w, h = (v * PX for v in (sh.left, sh.top, sh.width, sh.height))
        if sh.shape_type == 13:  # picture
            data = base64.b64encode(sh.image.blob).decode()
            out.append(f'<image x="{x}" y="{y}" width="{w}" height="{h}" xlink:href="data:{sh.image.content_type};base64,{data}"/>')
            continue
        if sh.shape_type == 1:
            try:
                fill = color(sh.fill.fore_color, None) if sh.fill.type == 1 else "none"
            except Exception:
                fill = "none"
            try:
                stroke = color(sh.line.color, None) if sh.line.fill.type == 1 else "none"
            except Exception:
                stroke = "none"
            out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{min(w, h) * 0.08}" fill="{fill or "none"}" stroke="{stroke or "none"}"/>')
        if sh.shape_type == 9:  # line
            out.append(f'<line x1="{x}" y1="{y}" x2="{x + w}" y2="{y + h}" stroke="#ccc"/>')
        if not sh.has_text_frame or not sh.text_frame.text.strip():
            continue
        tf = sh.text_frame
        ml = (tf.margin_left or 0) * PX
        mt = (tf.margin_top or 0) * PX
        maxw = w - ml - (tf.margin_right or 0) * PX
        lines = []
        for p in tf.paragraphs:
            runs = [(r.text, (r.font.size.pt if r.font.size else 18) * 96 / 72, r.font.bold, color(r.font.color, "#333")) for r in p.runs]
            if not runs:
                continue
            size = max(r[1] for r in runs)
            before = (p.space_before.pt * 96 / 72) if p.space_before else 0
            cur, curw = [], 0
            for t, sz, b, c in runs:
                for ch in t:
                    if curw + cw(ch, sz) > maxw and cur:
                        lines.append((cur, size, before)); before = 0
                        cur, curw = [], 0
                    cur.append((ch, sz, b, c)); curw += cw(ch, sz)
            lines.append((cur, size, before))
            al = p.alignment
        total = sum(s * 1.25 + b for _, s, b in lines)
        anchor = tf.vertical_anchor
        ty = y + mt + ((h - 2 * mt - total) / 2 if anchor == 3 else 0)
        if total > h + 2:
            warn.append(f"overflow {total:.0f}>{h:.0f}px: {tf.text[:40]!r}")
        for chars, size, before in lines:
            ty += before + size * 1.05
            lw = sum(cw(ch, sz) for ch, sz, _, _ in chars)
            align = tf.paragraphs[0].alignment
            tx = x + ml + ((maxw - lw) / 2 if align == 2 else (maxw - lw) if align == 3 else 0)
            for ch, sz, b, c in chars:
                out.append(f'<text x="{tx:.1f}" y="{ty:.1f}" font-size="{sz:.1f}" fill="{c}"{" font-weight=\"700\"" if b else ""}>{escape(ch)}</text>')
                tx += cw(ch, sz)
            ty += size * 0.2
    out.append("</svg>")
    svg = outdir / f"s{n:02d}.svg"
    svg.write_text("".join(out), encoding="utf-8")
    subprocess.run(["rsvg-convert", "-w", "1600", str(svg), "-o", str(outdir / f"s{n:02d}.png")], check=True)
    svg.unlink()
    for wmsg in warn:
        print(f"slide {n}: {wmsg}")
print("rendered", len(prs.slides))
