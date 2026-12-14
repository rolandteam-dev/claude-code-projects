"""Balanced journal entries. Debits and credits are non-negative cents."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.errors import BooksError, UnbalancedEntry
from ledger.models import Account, JournalEntry, JournalLine
from ledger.periods import assert_open, month_key
from ledger.seed import account_by_code


@dataclass
class Leg:
    account: Account
    debit_cents: int = 0
    credit_cents: int = 0
    payee: str = ""
    memo: str = ""


def leg(
    account: Account,
    *,
    debit: int = 0,
    credit: int = 0,
    payee: str = "",
    memo: str = "",
) -> Leg:
    if debit < 0 or credit < 0:
        raise UnbalancedEntry("use the opposite side instead of a negative amount")
    if (debit > 0) == (credit > 0):
        raise UnbalancedEntry("each line needs exactly one of debit or credit")
    return Leg(account, debit, credit, payee, memo)


def find_by_external(
    session: Session, entity_id: int, source: str, external_id: str
) -> JournalEntry | None:
    return session.scalar(
        select(JournalEntry).where(
            JournalEntry.entity_id == entity_id,
            JournalEntry.source == source,
            JournalEntry.external_id == external_id,
        )
    )


def post_entry(
    session: Session,
    *,
    entity_id: int,
    entry_date: date,
    memo: str,
    num: str,
    source: str,
    lines: list[Leg],
    external_id: str | None = None,
) -> JournalEntry:
    if external_id:
        existing = find_by_external(session, entity_id, source, external_id)
        if existing is not None:
            return existing
    if len(lines) < 2:
        raise UnbalancedEntry("a journal needs at least two lines")
    debits = sum(line.debit_cents for line in lines)
    credits = sum(line.credit_cents for line in lines)
    if debits != credits or debits <= 0:
        raise UnbalancedEntry("debits and credits must match and be greater than zero")
    month = month_key(entry_date)
    assert_open(session, entity_id, month)
    entry = JournalEntry(
        entity_id=entity_id,
        entry_date=entry_date,
        memo=memo,
        num=num,
        source=source,
        period_month=month,
        external_id=external_id,
    )
    session.add(entry)
    session.flush()
    for line in lines:
        if line.account.entity_id != entity_id:
            raise BooksError("account belongs to a different entity")
        if not line.account.postable:
            raise BooksError(f"{line.account.path} is not a postable account")
        session.add(
            JournalLine(
                entity_id=entity_id,
                entry_id=entry.id,
                account_id=line.account.id,
                debit_cents=line.debit_cents,
                credit_cents=line.credit_cents,
                payee=line.payee,
                memo=line.memo,
            )
        )
    session.flush()
    return entry


def reverse_entry(
    session: Session,
    entry: JournalEntry,
    *,
    on: date | None = None,
) -> JournalEntry:
    if entry.reversed_by_id:
        raise BooksError("this entry is already reversed")
    when = on or date.today()
    original_lines = list(entry.lines)
    if not original_lines:
        original_lines = list(
            session.scalars(select(JournalLine).where(JournalLine.entry_id == entry.id))
        )
    swapped: list[Leg] = []
    for line in original_lines:
        account = session.get(Account, line.account_id)
        if account is None:
            raise BooksError("journal line is missing its account")
        swapped.append(
            leg(
                account,
                debit=line.credit_cents,
                credit=line.debit_cents,
                payee=line.payee,
                memo=f"Reversal of {entry.num}".strip(),
            )
        )
    reversal = post_entry(
        session,
        entity_id=entry.entity_id,
        entry_date=when,
        memo=f"Reversal of {entry.num}: {entry.memo}".strip(),
        num=f"REV-{entry.num}" if entry.num else f"REV-{entry.id}",
        source="reversal",
        lines=swapped,
        external_id=f"rev:{entry.id}",
    )
    entry.reversed_by_id = reversal.id
    session.flush()
    return reversal


def lines_for_bank_offset(
    *,
    txn_amount_cents: int,
    source: Account,
    target: Account,
    payee: str,
    memo: str,
) -> list[Leg]:
    """Plaid-positive amounts leave the source account and credit it.

    That holds for both a bank (asset) and a card (liability): a card purchase
    credits the card, a card payment debits it.
    """
    if txn_amount_cents == 0:
        raise BooksError("a zero-amount transaction is not posted")
    if source.id == target.id:
        raise BooksError("the offset account is the same as the source account")
    amount = abs(txn_amount_cents)
    if txn_amount_cents > 0:
        return [
            leg(source, credit=amount, payee=payee, memo=memo),
            leg(target, debit=amount, payee=payee, memo=memo),
        ]
    return [
        leg(source, debit=amount, payee=payee, memo=memo),
        leg(target, credit=amount, payee=payee, memo=memo),
    ]


def require_code(session: Session, entity_id: int, code: str) -> Account:
    try:
        return account_by_code(session, entity_id, code)
    except KeyError as exc:
        raise BooksError(f"unknown account {code}") from exc
