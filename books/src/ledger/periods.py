"""Month status. Closed periods reject new journal lines; corrections are later reversals."""

from __future__ import annotations

import calendar
from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.errors import BooksError, PeriodLocked
from ledger.models import Period

TRANSITIONS = {
    "open": {"in_review", "closed"},
    "in_review": {"open", "closed"},
    "closed": set(),
}


def month_key(value: date) -> str:
    return f"{value.year:04d}-{value.month:02d}"


def month_end(month: str) -> date:
    year, mon = month.split("-")
    last = calendar.monthrange(int(year), int(mon))[1]
    return date(int(year), int(mon), last)


def get_period(session: Session, entity_id: int, month: str) -> Period | None:
    return session.scalar(
        select(Period).where(Period.entity_id == entity_id, Period.month == month)
    )


def ensure_period(session: Session, entity_id: int, month: str) -> Period:
    row = get_period(session, entity_id, month)
    if row is None:
        row = Period(entity_id=entity_id, month=month, status="open")
        session.add(row)
        session.flush()
    return row


def assert_open(session: Session, entity_id: int, month: str) -> Period:
    row = ensure_period(session, entity_id, month)
    if row.status == "closed":
        raise PeriodLocked(f"{month} is closed")
    return row


def set_status(session: Session, entity_id: int, month: str, status: str) -> Period:
    if status not in TRANSITIONS:
        raise BooksError("status must be open, in_review, or closed")
    row = ensure_period(session, entity_id, month)
    if status == row.status:
        return row
    if status not in TRANSITIONS[row.status]:
        raise BooksError(f"cannot move {month} from {row.status} to {status}")
    row.status = status
    session.flush()
    return row
