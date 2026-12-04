"""Optional submission-doc renderer: python docs/render_design.py (reportlab)."""
from html import escape
from pathlib import Path
import re

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas
from reportlab.platypus import Paragraph, Preformatted


ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "design.md"
OUTPUT = ROOT / "Aptos_P1_Design.pdf"
PAGE_WIDTH, PAGE_HEIGHT = A4
MARGIN = 48


def markup(value):
    value = escape(value)
    value = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", value)
    value = re.sub(r"`(.+?)`", r"<font name='Courier'>\1</font>", value)
    return value


def blocks(section):
    lines = section.strip().splitlines()
    title = lines[0].removeprefix("## ").strip()
    result = []
    paragraph = []
    code = []
    inside = False
    for line in lines[1:]:
        if line.startswith("```"):
            if inside:
                result.append(("code", "\n".join(code)))
                code = []
            elif paragraph:
                result.append(("paragraph", " ".join(paragraph)))
                paragraph = []
            inside = not inside
        elif inside:
            code.append(line)
        elif not line.strip():
            if paragraph:
                result.append(("paragraph", " ".join(paragraph)))
                paragraph = []
        else:
            paragraph.append(line.strip())
    if paragraph:
        result.append(("paragraph", " ".join(paragraph)))
    return title, result


def draw_section(pdf, number, title, items):
    for font_size in (9.8, 9.4, 9.0, 8.6, 8.2):
        body_style = ParagraphStyle("body", fontName="Helvetica", fontSize=font_size,
                                    leading=font_size * 1.36, textColor=colors.HexColor("#24313f"),
                                    alignment=TA_LEFT)
        code_style = ParagraphStyle("code", fontName="Courier", fontSize=font_size - 1,
                                    leading=font_size * 1.18)
        laid_out = []
        height = 0
        for kind, value in items:
            widget = (Paragraph(markup(value), body_style) if kind == "paragraph"
                      else Preformatted(value, code_style))
            _, block_height = widget.wrap(PAGE_WIDTH - 2 * MARGIN, PAGE_HEIGHT)
            laid_out.append((widget, block_height))
            height += block_height + 9
        if height <= PAGE_HEIGHT - 2 * MARGIN - 75:
            break
    else:
        raise ValueError(f"Page {number} does not fit at 8.2pt: {title}")

    pdf.setFillColor(colors.HexColor("#17304f"))
    pdf.setFont("Helvetica-Bold", 16)
    pdf.drawString(MARGIN, PAGE_HEIGHT - MARGIN, title)
    pdf.setStrokeColor(colors.HexColor("#c5d4e4"))
    pdf.line(MARGIN, PAGE_HEIGHT - MARGIN - 10, PAGE_WIDTH - MARGIN, PAGE_HEIGHT - MARGIN - 10)
    y = PAGE_HEIGHT - MARGIN - 34
    for widget, block_height in laid_out:
        widget.drawOn(pdf, MARGIN, y - block_height)
        y -= block_height + 9
    pdf.setStrokeColor(colors.HexColor("#c5d4e4"))
    pdf.line(MARGIN, 37, PAGE_WIDTH - MARGIN, 37)
    pdf.setFont("Helvetica", 8)
    pdf.setFillColor(colors.HexColor("#5c6874"))
    pdf.drawString(MARGIN, 25, "Aptos P1 | design draft for owner review")
    pdf.drawRightString(PAGE_WIDTH - MARGIN, 25, f"Page {number} of 2")
    pdf.showPage()


source = SOURCE.read_text(encoding="utf-8")
source = source[source.index("<!-- PAGE -->") + len("<!-- PAGE -->"):]
sections = source.split("<!-- PAGE -->")
if len(sections) != 2:
    raise ValueError(f"Expected two deliberate pages, found {len(sections)}")
pdf = canvas.Canvas(str(OUTPUT), pagesize=A4, pageCompression=1)
pdf.setTitle("Aptos P1 design document")
pdf.setAuthor("Aman Kundal - draft requiring owner review")
for number, section in enumerate(sections, 1):
    title, items = blocks(section)
    draw_section(pdf, number, title, items)
pdf.save()
print(f"Rendered {OUTPUT} ({len(sections)} pages)")
