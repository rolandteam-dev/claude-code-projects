"""Opening balances from a private JSON file. Nothing in git carries live balances.

The file shape is:

    {"as_of": "2026-07-31", "balances": {"bs.bank.8000": "100.00"}}

Positive amounts are normal balances: cash on hand, or a card balance owed.
The plug is Opening balance equity.
"""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path

from sqlalchemy.orm import Session

from ledger.errors import BooksError
from ledger.models import Entity
from ledger.money import parse_dollars
from ledger.posting.journal import leg, post_entry, require_code


def load_opening(session: Session, entity: Entity, payload: dict) -> dict:
    as_of = payload["as_of"]
    if isinstance(as_of, str):
        year, month, day = as_of.split("-")
        as_of = date(int(year), int(month), int(day))
    balances = payload.get("balances") or {}
    if not balances:
        raise BooksError("balances is empty")
    equity = require_code(session, entity.id, "eq.open")
    lines = []
    for code, raw in balances.items():
        cents = parse_dollars(raw)
        if cents == 0:
            continue
        account = require_code(session, entity.id, code)
        if account.normal == "debit":
            if cents > 0:
                lines.append(leg(account, debit=cents, memo="Opening balance"))
            else:
                lines.append(leg(account, credit=-cents, memo="Opening balance"))
        else:
            if cents > 0:
                lines.append(leg(account, credit=cents, memo="Opening balance"))
            else:
                lines.append(leg(account, debit=-cents, memo="Opening balance"))
    debits = sum(line.debit_cents for line in lines)
    credits = sum(line.credit_cents for line in lines)
    plug = debits - credits
    if plug > 0:
        lines.append(leg(equity, credit=plug, memo="Opening balance"))
    elif plug < 0:
        lines.append(leg(equity, debit=-plug, memo="Opening balance"))
    entry = post_entry(
        session,
        entity_id=entity.id,
        entry_date=as_of,
        memo="Opening balances",
        num="OPENING",
        source="manual",
        lines=lines,
        external_id=f"opening:{as_of.isoformat()}",
    )
    return {"journal_entry_id": entry.id, "lines": len(lines)}


def load_opening_file(session: Session, entity: Entity, path: Path) -> dict:
    return load_opening(session, entity, json.loads(path.read_text()))
