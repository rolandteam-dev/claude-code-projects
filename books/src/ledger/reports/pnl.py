"""Monthly profit and loss, plus transaction detail with a running balance."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.models import Account, Entity, JournalEntry, JournalLine
from ledger.periods import month_end

PNL_SECTIONS = ("income", "cogs", "expense", "other_income", "other_expense")
TOTAL_INCOME = "Total Income"
TOTAL_COGS = "Total Cost of Goods Sold"
GROSS_PROFIT = "Gross Profit"
TOTAL_EXPENSES = "Total Expenses"
NOI = "Net Operating Income"
TOTAL_OI = "Total Other Income"
TOTAL_OE = "Total Other Expenses"
NET_OTHER = "Net Other Income"
NET_INCOME = "Net Income"


@dataclass
class PnlLine:
    name: str
    path: str
    depth: int
    cents: int
    percent: float | None
    kind: str
    section: str
    code: str | None = None


@dataclass
class DetailRow:
    entry_date: date
    num: str
    payee: str
    memo: str
    cents: int
    running: int


@dataclass
class DetailAccount:
    path: str
    name: str
    code: str
    total_cents: int
    rows: list[DetailRow] = field(default_factory=list)


@dataclass
class PnlReport:
    month: str
    legal_name: str
    dba: str
    lines: list[PnlLine]
    totals: dict[str, int]
    detail: list[DetailAccount]
    basis_note: str


def _percent(cents: int, income: int) -> float | None:
    if income == 0:
        return None
    return round(cents / income * 100, 1)


def _signed(account: Account, debit: int, credit: int) -> int:
    if account.normal == "debit":
        return debit - credit
    return credit - debit


def activity_by_account(session: Session, entity_id: int, month: str) -> dict[int, int]:
    rows = session.execute(
        select(JournalLine, Account, JournalEntry)
        .join(Account, Account.id == JournalLine.account_id)
        .join(JournalEntry, JournalEntry.id == JournalLine.entry_id)
        .where(
            JournalLine.entity_id == entity_id,
            JournalEntry.period_month == month,
            Account.report_section.in_(PNL_SECTIONS),
        )
    )
    totals: dict[int, int] = {}
    for line, account, _entry in rows:
        totals[account.id] = totals.get(account.id, 0) + _signed(
            account, line.debit_cents, line.credit_cents
        )
    return totals


def _children(accounts: list[Account]) -> dict[int | None, list[Account]]:
    grouped: dict[int | None, list[Account]] = {}
    for account in accounts:
        grouped.setdefault(account.parent_id, []).append(account)
    for group in grouped.values():
        group.sort(key=lambda row: row.sort)
    return grouped


def build_pnl(session: Session, entity: Entity, month: str) -> PnlReport:
    accounts = list(
        session.scalars(
            select(Account).where(
                Account.entity_id == entity.id,
                Account.report_section.in_(PNL_SECTIONS),
            )
        )
    )
    own = activity_by_account(session, entity.id, month)
    grouped = _children(accounts)
    roots = [row for row in accounts if row.parent_id is None or row.parent_id not in {a.id for a in accounts}]
    roots.sort(key=lambda row: row.sort)

    section_totals = {section: 0 for section in PNL_SECTIONS}

    def render(account: Account, depth: int) -> tuple[int, list[PnlLine]]:
        children = grouped.get(account.id, [])
        mine = own.get(account.id, 0)
        rendered_children: list[PnlLine] = []
        child_total = 0
        for child in children:
            amount, child_lines = render(child, depth + 1)
            child_total += amount
            rendered_children.extend(child_lines)
        total = mine + child_total
        if total == 0:
            return 0, []
        block: list[PnlLine] = []
        if children:
            block.append(
                PnlLine(
                    account.name,
                    account.path,
                    depth,
                    0,
                    None,
                    "header",
                    account.report_section,
                    account.code,
                )
            )
            if mine:
                block.append(
                    PnlLine(
                        account.name,
                        account.path,
                        depth,
                        mine,
                        None,
                        "account",
                        account.report_section,
                        account.code,
                    )
                )
            block.extend(rendered_children)
            block.append(
                PnlLine(
                    f"Total {account.name}",
                    account.path,
                    depth,
                    total,
                    None,
                    "total",
                    account.report_section,
                    account.code,
                )
            )
        else:
            block.append(
                PnlLine(
                    account.name,
                    account.path,
                    depth,
                    total,
                    None,
                    "account",
                    account.report_section,
                    account.code,
                )
            )
        return total, block

    lines: list[PnlLine] = []
    for root in roots:
        amount, block = render(root, 0)
        if amount:
            section_totals[root.report_section] += amount
            lines.extend(block)

    income = section_totals["income"]
    cogs = section_totals["cogs"]
    expense = section_totals["expense"]
    other_income = section_totals["other_income"]
    other_expense = section_totals["other_expense"]
    gross = income - cogs
    noi = gross - expense
    net_other = other_income - other_expense
    net = noi + net_other
    totals = {
        TOTAL_INCOME: income,
        TOTAL_COGS: cogs,
        GROSS_PROFIT: gross,
        TOTAL_EXPENSES: expense,
        NOI: noi,
        TOTAL_OI: other_income,
        TOTAL_OE: other_expense,
        NET_OTHER: net_other,
        NET_INCOME: net,
    }

    def with_percent(line: PnlLine) -> PnlLine:
        if line.kind != "header":
            line.percent = _percent(line.cents, income)
        return line

    ordered: list[PnlLine] = []

    def take(section: str) -> None:
        for line in lines:
            if line.section == section:
                ordered.append(with_percent(line))

    def computed(name: str, cents: int, kind: str = "computed") -> None:
        ordered.append(PnlLine(name, name, 0, cents, _percent(cents, income), kind, kind))

    take("income")
    computed(TOTAL_INCOME, income, "total")
    take("cogs")
    computed(TOTAL_COGS, cogs, "total")
    computed(GROSS_PROFIT, gross)
    take("expense")
    computed(TOTAL_EXPENSES, expense, "total")
    computed(NOI, noi)
    take("other_income")
    computed(TOTAL_OI, other_income, "total")
    take("other_expense")
    computed(TOTAL_OE, other_expense, "total")
    computed(NET_OTHER, net_other)
    computed(NET_INCOME, net)

    detail = _detail(session, entity.id, month)
    return PnlReport(
        month=month,
        legal_name=entity.legal_name,
        dba=entity.dba,
        lines=ordered,
        totals=totals,
        detail=detail,
        basis_note=(
            "Cash-basis replica of the Simple Numbers close. Commission income is "
            "journaled per closing. Internal management report; not an audit, review, "
            "or compilation."
        ),
    )


def _detail(session: Session, entity_id: int, month: str) -> list[DetailAccount]:
    rows = session.execute(
        select(JournalLine, Account, JournalEntry)
        .join(Account, Account.id == JournalLine.account_id)
        .join(JournalEntry, JournalEntry.id == JournalLine.entry_id)
        .where(
            JournalLine.entity_id == entity_id,
            JournalEntry.period_month == month,
            Account.report_section.in_(PNL_SECTIONS),
        )
        .order_by(Account.sort, JournalEntry.entry_date, JournalLine.id)
    )
    grouped: dict[int, DetailAccount] = {}
    for line, account, entry in rows:
        bucket = grouped.get(account.id)
        if bucket is None:
            bucket = DetailAccount(account.path, account.name, account.code, 0)
            grouped[account.id] = bucket
        signed = _signed(account, line.debit_cents, line.credit_cents)
        bucket.total_cents += signed
        bucket.rows.append(
            DetailRow(
                entry_date=entry.entry_date,
                num=entry.num,
                payee=line.payee,
                memo=line.memo or entry.memo,
                cents=signed,
                running=bucket.total_cents,
            )
        )
    return [grouped[key] for key in grouped]


def account_totals(report: PnlReport) -> dict[str, int]:
    """Leaf and direct account paths (not subtotal rows) for variance."""
    totals: dict[str, int] = {}
    for line in report.lines:
        if line.kind == "account":
            totals[line.path] = line.cents
        elif line.kind == "total" and line.path == line.name.removeprefix("Total "):
            # Parent total uses the parent path. Prefer it when the target names the parent.
            totals.setdefault(line.path, line.cents)
            totals[f"Total {line.path}"] = line.cents
    totals.update(report.totals)
    return totals


def report_public(report: PnlReport) -> dict:
    return {
        "month": report.month,
        "legal_name": report.legal_name,
        "dba": report.dba,
        "basis_note": report.basis_note,
        "through": month_end(report.month).isoformat(),
        "totals": report.totals,
        "lines": [
            {
                "name": line.name,
                "path": line.path,
                "depth": line.depth,
                "cents": line.cents,
                "percent": line.percent,
                "kind": line.kind,
                "section": line.section,
                "code": line.code,
            }
            for line in report.lines
        ],
        "detail": [
            {
                "path": account.path,
                "name": account.name,
                "code": account.code,
                "total_cents": account.total_cents,
                "rows": [
                    {
                        "date": row.entry_date.isoformat(),
                        "num": row.num,
                        "payee": row.payee,
                        "memo": row.memo,
                        "cents": row.cents,
                        "running": row.running,
                    }
                    for row in account.rows
                ],
            }
            for account in report.detail
        ],
    }
