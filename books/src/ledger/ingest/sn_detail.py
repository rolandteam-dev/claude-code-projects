"""Parse a pdftotext Profit & Loss Detail into sn_line totals and optional history rules.

The parser is intentionally strict about money and loose about layout. It is
meant for a local text export, not for files committed to git.
"""

from __future__ import annotations

import re

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.categorize.normalize import merchant_key
from ledger.coa import ASK_CODES
from ledger.models import Account, Entity, Rule, SnLine
from ledger.money import parse_dollars

_MONEY = re.compile(r"-?\$?\(?\d{1,3}(?:,\d{3})*\.\d{2}\)?|-?\$?\d+\.\d{2}")
_DATE = re.compile(r"^(\d{2})/(\d{2})/(\d{4})\s+(.*)$")
_TOTAL_FOR = re.compile(r"^Total for (.+?)\s+(" + _MONEY.pattern + r")\s*$", re.IGNORECASE)
_TOTAL = re.compile(
    r"^Total (Income|Cost of Goods Sold|Expenses|Other Income|Other Expenses)\s+("
    + _MONEY.pattern
    + r")\s*$",
    re.IGNORECASE,
)
_SECTION_PREFIXES = (
    "Income:",
    "Cost of Goods Sold:",
    "Expenses:",
    "Other Income:",
    "Other Expenses:",
    "Ordinary Income/Expense:",
)


def _strip_known_prefix(path: str) -> str:
    changed = True
    while changed and path:
        changed = False
        for prefix in _SECTION_PREFIXES:
            if path.startswith(prefix):
                path = path[len(prefix) :]
                changed = True
                break
    return path


_TOTAL_SECTION = {
    "income": "Income",
    "cost of goods sold": "Cost of Goods Sold",
    "expenses": "Expenses",
    "other income": "Other Income",
    "other expenses": "Other Expenses",
}


_MEMO_LEAD = re.compile(r"^(DEBIT|CREDIT|JOURNAL ENTRY|CHECK|CHK|BILL)\s+", re.IGNORECASE)


def payee_from_memo(memo: str) -> str:
    return merchant_key(_MEMO_LEAD.sub("", memo).strip())


def parse_detail(text: str, names: set[str]) -> dict:
    stack: list[str] = []
    totals: dict[str, int] = {}
    transactions: list[dict] = []
    for raw in text.splitlines():
        line = " ".join(raw.split())
        if not line:
            continue
        total_for = _TOTAL_FOR.match(line)
        if total_for:
            name = total_for.group(1).strip()
            amount = parse_dollars(total_for.group(2))
            path = _strip_known_prefix(":".join(stack))
            if path:
                totals[path] = amount
            if stack and stack[-1] == name:
                stack.pop()
            elif name in stack:
                while stack and stack[-1] != name:
                    stack.pop()
                if stack:
                    stack.pop()
            continue
        total = _TOTAL.match(line)
        if total:
            section = _TOTAL_SECTION[total.group(1).lower()]
            totals[f"Total {section}"] = parse_dollars(total.group(2))
            if section in stack:
                while stack and stack[-1] != section:
                    stack.pop()
                if stack:
                    stack.pop()
            continue
        dated = _DATE.match(line)
        if dated and stack:
            rest = dated.group(4)
            amounts = list(_MONEY.finditer(rest))
            if not amounts:
                continue
            amount_match = amounts[-2] if len(amounts) >= 2 else amounts[-1]
            memo = rest[: amount_match.start()].strip()
            path = _strip_known_prefix(":".join(stack))
            transactions.append(
                {
                    "date": f"{dated.group(3)}-{dated.group(1)}-{dated.group(2)}",
                    "memo": memo,
                    "amount_cents": parse_dollars(amount_match.group(0)),
                    "path": path,
                }
            )
            continue
        header = line
        header = _MONEY.sub("", header).strip(" -:")
        if header in names:
            stack.append(header)
    return {"totals": totals, "transactions": transactions}


def import_sn_detail(
    session: Session,
    entity: Entity,
    text: str,
    month: str,
    *,
    learn_history: bool = False,
) -> dict:
    names = set(
        session.scalars(select(Account.name).where(Account.entity_id == entity.id))
    )
    names.update(
        {
            "Income",
            "Cost of Goods Sold",
            "Expenses",
            "Other Income",
            "Other Expenses",
            "Ordinary Income/Expense",
        }
    )
    parsed = parse_detail(text, names)
    for path, amount in parsed["totals"].items():
        row = session.scalar(
            select(SnLine).where(
                SnLine.entity_id == entity.id,
                SnLine.period_month == month,
                SnLine.report == "pnl_detail",
                SnLine.account_path == path,
            )
        )
        if row is None:
            row = SnLine(
                entity_id=entity.id,
                period_month=month,
                report="pnl_detail",
                account_path=path,
                amount_cents=amount,
            )
            session.add(row)
        else:
            row.amount_cents = amount
    learned = 0
    if learn_history:
        by_path = {
            account.path: account
            for account in session.scalars(
                select(Account).where(Account.entity_id == entity.id, Account.postable.is_(True))
            )
        }
        counts: dict[tuple[str, int], int] = {}
        for txn in parsed["transactions"]:
            account = by_path.get(txn["path"])
            if account is None or account.code in ASK_CODES or account.report_section == "equity":
                continue
            key = payee_from_memo(txn["memo"])
            if not key or "JOURNAL" in key:
                continue
            counts[(key, account.id)] = counts.get((key, account.id), 0) + 1
        for (key, account_id), hits in counts.items():
            row = session.scalar(
                select(Rule).where(
                    Rule.entity_id == entity.id,
                    Rule.source == "history",
                    Rule.merchant_key == key,
                )
            )
            if row is None:
                row = Rule(
                    entity_id=entity.id,
                    source="history",
                    merchant_key=key,
                    pattern=re.escape(key),
                    priority=60,
                    auto_post=True,
                    active=True,
                    note="Learned from a P&L detail export",
                )
                session.add(row)
            row.account_id = account_id
            row.hits = hits
            learned += 1
    session.flush()
    return {
        "totals": len(parsed["totals"]),
        "transactions": len(parsed["transactions"]),
        "history_rules": learned,
    }
