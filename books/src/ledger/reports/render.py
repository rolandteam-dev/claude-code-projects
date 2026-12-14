"""PDF and XLSX for the monthly P&L and P&L detail."""

from __future__ import annotations

from io import BytesIO
from pathlib import Path

from openpyxl import Workbook
from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import inch
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from ledger.money import format_cents
from ledger.reports.pnl import PnlReport


def _money(cents: int, kind: str) -> str:
    if kind == "header":
        return ""
    return format_cents(cents)


def _pct(percent: float | None, kind: str) -> str:
    if kind == "header" or percent is None:
        return ""
    return f"{percent:.1f}%"


def build_pdf(report: PnlReport) -> bytes:
    buffer = BytesIO()
    doc = SimpleDocTemplate(
        buffer,
        pagesize=letter,
        leftMargin=0.7 * inch,
        rightMargin=0.7 * inch,
        topMargin=0.7 * inch,
        bottomMargin=0.7 * inch,
        title=f"{report.legal_name} P&L {report.month}",
    )
    styles = getSampleStyleSheet()
    title = ParagraphStyle("title", parent=styles["Heading1"], fontName="Times-Bold", fontSize=16, leading=20)
    sub = ParagraphStyle("sub", parent=styles["Normal"], fontName="Times-Roman", fontSize=10, leading=13, textColor=colors.HexColor("#333333"))
    story = [
        Paragraph(report.legal_name, title),
        Paragraph(f"({report.dba})", sub),
        Spacer(1, 8),
        Paragraph(f"Profit and Loss — {report.month}", styles["Heading2"]),
        Paragraph(report.basis_note, sub),
        Spacer(1, 12),
    ]
    data = [["Account", "Amount", "% of Income"]]
    for line in report.lines:
        indent = " " * (line.depth * 2)
        data.append([f"{indent}{line.name}", _money(line.cents, line.kind), _pct(line.percent, line.kind)])
    table = Table(data, colWidths=[4.6 * inch, 1.3 * inch, 1.1 * inch])
    table.setStyle(
        TableStyle(
            [
                ("FONTNAME", (0, 0), (-1, 0), "Times-Bold"),
                ("FONTNAME", (0, 1), (-1, -1), "Times-Roman"),
                ("FONTSIZE", (0, 0), (-1, -1), 9),
                ("ALIGN", (1, 0), (-1, -1), "RIGHT"),
                ("LINEBELOW", (0, 0), (-1, 0), 0.5, colors.black),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
                ("TOPPADDING", (0, 0), (-1, -1), 3),
            ]
        )
    )
    story.append(table)
    story.append(Spacer(1, 18))
    story.append(Paragraph("Profit and Loss Detail", styles["Heading2"]))
    for account in report.detail:
        story.append(Spacer(1, 8))
        story.append(Paragraph(account.path, styles["Heading3"]))
        detail = [["Date", "Num", "Payee", "Memo", "Amount", "Balance"]]
        for row in account.rows:
            detail.append(
                [
                    row.entry_date.isoformat(),
                    row.num,
                    row.payee,
                    row.memo[:80],
                    format_cents(row.cents),
                    format_cents(row.running),
                ]
            )
        detail.append(["", "", "", "Total", format_cents(account.total_cents), ""])
        detail_table = Table(
            detail,
            colWidths=[0.9 * inch, 1.1 * inch, 1.3 * inch, 2.2 * inch, 0.9 * inch, 0.9 * inch],
        )
        detail_table.setStyle(
            TableStyle(
                [
                    ("FONTNAME", (0, 0), (-1, 0), "Times-Bold"),
                    ("FONTNAME", (0, 1), (-1, -1), "Times-Roman"),
                    ("FONTSIZE", (0, 0), (-1, -1), 8),
                    ("ALIGN", (4, 0), (-1, -1), "RIGHT"),
                    ("LINEBELOW", (0, 0), (-1, 0), 0.4, colors.black),
                ]
            )
        )
        story.append(detail_table)
    doc.build(story)
    return buffer.getvalue()


def build_xlsx(report: PnlReport) -> bytes:
    book = Workbook()
    summary = book.active
    summary.title = "Profit and Loss"
    summary.append([report.legal_name, report.dba, report.month])
    summary.append([report.basis_note])
    summary.append([])
    summary.append(["Account", "Amount", "Percent of income", "Path", "Kind"])
    for line in report.lines:
        summary.append(
            [
                line.name,
                None if line.kind == "header" else line.cents / 100,
                line.percent,
                line.path,
                line.kind,
            ]
        )
    detail = book.create_sheet("P&L Detail")
    detail.append(["Account", "Date", "Num", "Payee", "Memo", "Amount", "Balance"])
    for account in report.detail:
        for row in account.rows:
            detail.append(
                [
                    account.path,
                    row.entry_date.isoformat(),
                    row.num,
                    row.payee,
                    row.memo,
                    row.cents / 100,
                    row.running / 100,
                ]
            )
    buffer = BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def write_reports(report: PnlReport, directory: Path) -> dict[str, str]:
    directory.mkdir(parents=True, exist_ok=True)
    stem = f"{report.legal_name.replace(' ', '_')}_PnL_{report.month}"
    pdf_path = directory / f"{stem}.pdf"
    xlsx_path = directory / f"{stem}.xlsx"
    pdf_path.write_bytes(build_pdf(report))
    xlsx_path.write_bytes(build_xlsx(report))
    return {"pdf": str(pdf_path), "xlsx": str(xlsx_path)}
