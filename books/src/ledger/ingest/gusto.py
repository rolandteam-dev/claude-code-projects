"""Gusto CSV import.

Each row is an expense (fee, employer_tax, wages, contractor). The journal
credits WF Payroll (6641) for the row amount. Bank lines on 6641 that say
Gusto are left for review so they are not expensed a second time.

Payee-to-account overrides come from GUSTO_PAYEE_MAP. Unknown contractor
payees are skipped with a reason instead of being guessed.
"""

from __future__ import annotations

import csv
import io
from datetime import date

from sqlalchemy.orm import Session

from ledger.categorize.normalize import normalize_text
from ledger.config import Settings
from ledger.errors import BooksError
from ledger.models import Entity
from ledger.posting.journal import leg, post_entry, require_code

KIND_ACCOUNT = {
    "fee": "exp.staff.ben.processing",
    "employer_tax": "exp.staff.ben.taxes.er",
    "wages": "exp.staff.sal.mm.wages",
}


def import_gusto_csv(
    session: Session,
    entity: Entity,
    text: str,
    settings: Settings,
) -> dict:
    reader = csv.DictReader(io.StringIO(text))
    if reader.fieldnames is None:
        raise BooksError("Gusto CSV needs a header row")
    fields = {name.strip().lower() for name in reader.fieldnames}
    required = {"date", "amount", "kind"}
    missing = required - fields
    if missing:
        raise BooksError(f"Gusto CSV is missing columns: {', '.join(sorted(missing))}")
    posted = 0
    skipped: list[dict] = []
    payroll = require_code(session, entity.id, "bs.bank.6641")
    for index, row in enumerate(reader, start=2):
        normalized = {((key or "").strip().lower()): (value or "").strip() for key, value in row.items()}
        kind = normalized.get("kind", "").lower()
        if not kind:
            continue
        try:
            year, month, day = normalized["date"].split("-")
            when = date(int(year), int(month), int(day))
            from ledger.money import parse_dollars

            amount = parse_dollars(normalized["amount"])
        except (BooksError, ValueError) as exc:
            skipped.append({"line": index, "reason": str(exc)})
            continue
        if amount <= 0:
            skipped.append({"line": index, "reason": "amount must be positive"})
            continue
        payee = normalized.get("payee", "")
        description = normalized.get("description", "") or kind
        if kind == "contractor":
            code = settings.gusto_payee_map.get(normalize_text(payee))
            if not code:
                skipped.append(
                    {
                        "line": index,
                        "reason": "contractor payee is not in GUSTO_PAYEE_MAP",
                    }
                )
                continue
        elif kind in KIND_ACCOUNT:
            code = KIND_ACCOUNT[kind]
        else:
            skipped.append({"line": index, "reason": f"unknown kind {kind}"})
            continue
        expense = require_code(session, entity.id, code)
        external = normalized.get("external_id") or f"gusto:{when.isoformat()}:{index}"
        post_entry(
            session,
            entity_id=entity.id,
            entry_date=when,
            memo=description,
            num=external[:32],
            source="gusto",
            lines=[
                leg(expense, debit=amount, payee=payee, memo=description),
                leg(payroll, credit=amount, payee=payee or "Gusto", memo=description),
            ],
            external_id=external,
        )
        posted += 1
    session.flush()
    return {"posted": posted, "skipped": skipped}
