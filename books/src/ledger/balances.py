"""Ledger balances for reconciliation. Positive means a normal balance."""

from __future__ import annotations

from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.models import Account, JournalEntry, JournalLine


def signed_line(account: Account, debit_cents: int, credit_cents: int) -> int:
    if account.normal == "debit":
        return debit_cents - credit_cents
    return credit_cents - debit_cents


def ledger_balance(session: Session, account: Account, as_of: date) -> int:
    rows = session.execute(
        select(JournalLine, JournalEntry)
        .join(JournalEntry, JournalEntry.id == JournalLine.entry_id)
        .where(JournalLine.account_id == account.id, JournalEntry.entry_date <= as_of)
    )
    return sum(signed_line(account, line.debit_cents, line.credit_cents) for line, _entry in rows)
