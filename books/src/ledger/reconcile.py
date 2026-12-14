"""Compare a month's P&L to a target file or to imported Simple Numbers lines.

The October 2026 acceptance totals live in config and are checked against the
live ledger when you run this command. Tests use synthetic targets.
"""

from __future__ import annotations

import json
from pathlib import Path

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ledger.models import Entity, SnLine, Variance
from ledger.money import format_cents
from ledger.reports.pnl import PnlReport, account_totals, build_pnl

SUMMARY_KEYS = (
    "Total Income",
    "Total Cost of Goods Sold",
    "Gross Profit",
    "Total Expenses",
    "Net Operating Income",
    "Net Other Income",
    "Net Income",
)


def load_target(source: str) -> dict:
    text = source.strip()
    if text.startswith("{"):
        data = json.loads(text)
    else:
        data = json.loads(Path(text).read_text())
    if "totals" not in data and "accounts" not in data:
        raise ValueError("target JSON needs totals and/or accounts")
    return data


def books_amounts(report: PnlReport) -> dict[str, int]:
    amounts = account_totals(report)
    for key in SUMMARY_KEYS:
        if key in report.totals:
            amounts[key] = report.totals[key]
    return amounts


def compare(report: PnlReport, target: dict) -> list[dict]:
    tolerance = int(target.get("tolerance_cents", 100))
    books = books_amounts(report)
    wanted: dict[str, int] = {}
    for key, value in (target.get("totals") or {}).items():
        wanted[key] = int(value)
    for key, value in (target.get("accounts") or {}).items():
        wanted[key] = int(value)
    rows = []
    for key in list(wanted):
        actual = books.get(key, 0)
        expected = wanted[key]
        diff = actual - expected
        rows.append(
            {
                "line": key,
                "books_cents": actual,
                "target_cents": expected,
                "diff_cents": diff,
                "within_tolerance": abs(diff) <= tolerance,
            }
        )
    return rows


def compare_sn(session: Session, entity: Entity, report: PnlReport) -> list[dict]:
    lines = session.scalars(
        select(SnLine).where(
            SnLine.entity_id == entity.id,
            SnLine.period_month == report.month,
            SnLine.report == "pnl_detail",
        )
    )
    books = books_amounts(report)
    rows = []
    for line in lines:
        actual = books.get(line.account_path, 0)
        diff = actual - line.amount_cents
        rows.append(
            {
                "line": line.account_path,
                "books_cents": actual,
                "target_cents": line.amount_cents,
                "diff_cents": diff,
                "within_tolerance": abs(diff) <= 100,
            }
        )
    return rows


def store_variance(session: Session, entity_id: int, month: str, rows: list[dict]) -> None:
    session.execute(
        delete(Variance).where(Variance.entity_id == entity_id, Variance.period_month == month)
    )
    for row in rows:
        session.add(
            Variance(
                entity_id=entity_id,
                period_month=month,
                account_path=row["line"],
                books_cents=row["books_cents"],
                target_cents=row["target_cents"],
                diff_cents=row["diff_cents"],
                within_tolerance=row["within_tolerance"],
            )
        )
    session.flush()


def render_table(month: str, rows: list[dict]) -> str:
    header = f"P&L reconciliation — {month}"
    rule = "-" * 88
    lines = [header, rule, f"{'Line':<42}{'Books':>14}{'Target':>14}{'Diff':>14}  "]
    for row in rows:
        flag = "ok" if row["within_tolerance"] else "DIFF"
        lines.append(
            f"{row['line'][:42]:<42}"
            f"{format_cents(row['books_cents']):>14}"
            f"{format_cents(row['target_cents']):>14}"
            f"{format_cents(row['diff_cents']):>14}  {flag}"
        )
    failed = [row for row in rows if not row["within_tolerance"]]
    lines.append(rule)
    lines.append(f"{len(rows) - len(failed)} within tolerance, {len(failed)} outside.")
    return "\n".join(lines)


def run_reconcile(session: Session, entity: Entity, month: str, target: dict | None, *, use_sn: bool) -> tuple[list[dict], str]:
    report = build_pnl(session, entity, month)
    rows: list[dict] = []
    if target is not None:
        rows.extend(compare(report, target))
    if use_sn:
        rows.extend(compare_sn(session, entity, report))
    store_variance(session, entity.id, month, rows)
    return rows, render_table(month, rows)
