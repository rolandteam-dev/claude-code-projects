"""Gusto payroll import.

Each row is an expense (fee, employer_tax, wages, contractor). The journal
credits WF Payroll (6641) for the row amount. After a successful import,
matching Gusto withdrawals on 6641 are ignored so payroll cash is not
expensed a second time.

CSV rows and JSON (including Gusto API payroll objects) are accepted.
Payee-to-account overrides come from GUSTO_PAYEE_MAP. Unknown contractor
payees are skipped with a reason instead of being guessed.
"""

from __future__ import annotations

import csv
import io
import json
from datetime import date, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session, joinedload

from ledger.categorize.normalize import normalize_text
from ledger.config import Settings
from ledger.errors import BooksError
from ledger.models import Entity, RawTxn, SourceAccount, Suggestion
from ledger.money import parse_dollars
from ledger.posting.journal import find_by_external, leg, post_entry, require_code

KIND_ACCOUNT = {
    "fee": "exp.staff.ben.processing",
    "employer_tax": "exp.staff.ben.taxes.er",
    "wages": "exp.staff.sal.mm.wages",
}
_OPEN_STATUSES = {"unreviewed", "suggested", "needs_closing"}
_MATCH_WINDOW_DAYS = 4


def _parse_date(value: object) -> date:
    text = str(value or "").strip()
    year, month, day = text.split("-")
    return date(int(year), int(month), int(day))


def _as_dollars(value: object) -> str:
    if value in (None, ""):
        raise BooksError("amount is missing")
    return str(value)


def _row_from_mapping(raw: dict, index: int) -> dict:
    return {((key or "").strip().lower()): raw[key] for key in raw}


def parse_gusto_csv(text: str) -> list[dict]:
    reader = csv.DictReader(io.StringIO(text))
    if reader.fieldnames is None:
        raise BooksError("Gusto CSV needs a header row")
    fields = {name.strip().lower() for name in reader.fieldnames}
    required = {"date", "amount", "kind"}
    missing = required - fields
    if missing:
        raise BooksError(f"Gusto CSV is missing columns: {', '.join(sorted(missing))}")
    rows = []
    for index, row in enumerate(reader, start=2):
        normalized = {
            ((key or "").strip().lower()): (value or "").strip() for key, value in row.items()
        }
        normalized["_line"] = index
        rows.append(normalized)
    return rows


def _payroll_rows(payroll: dict, index: int) -> list[dict]:
    if payroll.get("kind") or payroll.get("amount"):
        row = _row_from_mapping(payroll, index)
        row["_line"] = index
        return [row]
    totals = payroll.get("totals") if isinstance(payroll.get("totals"), dict) else {}
    when = payroll.get("check_date") or payroll.get("date") or payroll.get("processed_date")
    payroll_id = str(
        payroll.get("uuid") or payroll.get("payroll_uuid") or payroll.get("id") or f"run-{index}"
    )
    rows: list[dict] = []
    mapping = (
        ("wages", totals.get("gross_pay") or payroll.get("gross_pay") or totals.get("net_pay")),
        (
            "employer_tax",
            totals.get("employer_taxes") or payroll.get("employer_taxes"),
        ),
        (
            "fee",
            payroll.get("fee")
            or totals.get("fee")
            or totals.get("fees")
            or payroll.get("payroll_fee"),
        ),
    )
    for kind, amount in mapping:
        if amount in (None, "", "0", "0.00"):
            continue
        rows.append(
            {
                "date": when,
                "amount": amount,
                "kind": kind,
                "payee": "Gusto",
                "description": f"Gusto {kind.replace('_', ' ')}",
                "external_id": f"gusto:{payroll_id}:{kind}",
                "_line": index,
                "_debit": totals.get("company_debit") or payroll.get("company_debit"),
            }
        )
    if not rows:
        raise BooksError("Gusto payroll is missing wages, taxes, or fees")
    return rows


def parse_gusto_payload(payload: object) -> list[dict]:
    if payload is None:
        raise BooksError("pass Gusto CSV text or JSON payroll runs")
    if isinstance(payload, str):
        text = payload.strip()
        if not text:
            raise BooksError("pass Gusto CSV text or JSON payroll runs")
        if text[0] in "{[":
            return parse_gusto_payload(json.loads(text))
        return parse_gusto_csv(text)
    if isinstance(payload, list):
        rows: list[dict] = []
        for index, item in enumerate(payload, start=1):
            if not isinstance(item, dict):
                raise BooksError("each Gusto payroll must be an object")
            rows.extend(_payroll_rows(item, index))
        return rows
    if not isinstance(payload, dict):
        raise BooksError("Gusto import body must be an object")
    if payload.get("text"):
        return parse_gusto_payload(str(payload["text"]))
    if payload.get("csv"):
        return parse_gusto_csv(str(payload["csv"]))
    for key in ("rows", "payrolls", "runs", "payroll"):
        if payload.get(key) is not None:
            value = payload[key]
            if isinstance(value, dict):
                value = [value]
            return parse_gusto_payload(value)
    if payload.get("kind") or payload.get("totals") or payload.get("check_date"):
        return _payroll_rows(payload, 1)
    raise BooksError("pass csv, text, rows, payrolls, or runs")


def _clear_amount(row: dict, journal_cents: int) -> int:
    """Bank debit for this component. Prefer an explicit NET/TAX field when present."""
    kind = str(row.get("kind") or "").strip().lower()
    keys = ("net_pay", "net") if kind == "wages" else ()
    if kind in {"employer_tax", "tax"}:
        keys = ("tax", "tax_debit", "tax_amount")
    for key in keys:
        if row.get(key) not in (None, ""):
            return parse_dollars(_as_dollars(row.get(key)))
    return journal_cents


def _txn_date(txn: RawTxn) -> date | None:
    return txn.posted_on or txn.authorized_on


def clear_gusto_withdrawals(
    session: Session,
    entity: Entity,
    targets: list[tuple[date, int]],
) -> int:
    if not targets:
        return 0
    source = session.scalar(
        select(SourceAccount).where(
            SourceAccount.entity_id == entity.id,
            SourceAccount.mask == "6641",
            SourceAccount.alias.is_(False),
        )
    )
    if source is None:
        return 0
    rows = list(
        session.scalars(
            select(RawTxn)
            .where(
                RawTxn.entity_id == entity.id,
                RawTxn.source_account_id == source.id,
                RawTxn.pending.is_(False),
            )
            .options(joinedload(RawTxn.source_account))
        ).unique()
    )
    ignored = 0
    claimed: set[int] = set()
    for when, amount in targets:
        window_start = when - timedelta(days=_MATCH_WINDOW_DAYS)
        window_end = when + timedelta(days=_MATCH_WINDOW_DAYS)
        matches = []
        for txn in rows:
            if txn.id in claimed:
                continue
            posted = txn.posted_on or txn.authorized_on
            if posted is None or posted < window_start or posted > window_end:
                continue
            text = normalize_text(txn.name, txn.merchant, txn.description)
            if "GUSTO" not in text:
                continue
            if abs(txn.amount_cents) != abs(amount):
                continue
            matches.append(txn)
        open_matches = [txn for txn in matches if txn.status in _OPEN_STATUSES]
        if not open_matches:
            continue
        open_matches.sort(
            key=lambda txn: (
                abs(((_txn_date(txn) or when) - when).days),
                txn.id,
            )
        )
        txn = open_matches[0]
        txn.status = "ignored"
        suggestion = session.scalar(select(Suggestion).where(Suggestion.raw_txn_id == txn.id))
        if suggestion is not None:
            suggestion.decision = "rejected"
            suggestion.auto_posted = False
            suggestion.rationale = (
                "Gusto payroll withdrawal cleared after the payroll import. "
                "Wages, taxes, and fees are already journaled."
            )
        claimed.add(txn.id)
        ignored += 1
    session.flush()
    return ignored


def import_gusto_rows(
    session: Session,
    entity: Entity,
    rows: list[dict],
    settings: Settings,
) -> dict:
    posted = 0
    skipped: list[dict] = []
    clear_targets: list[tuple[date, int]] = []
    payroll = require_code(session, entity.id, "bs.bank.6641")
    for row in rows:
        kind = str(row.get("kind") or "").strip().lower()
        if not kind:
            continue
        line = row.get("_line")
        try:
            when = _parse_date(row.get("date"))
            amount = parse_dollars(_as_dollars(row.get("amount")))
        except (BooksError, ValueError) as exc:
            skipped.append({"line": line, "reason": str(exc)})
            continue
        if amount <= 0:
            skipped.append({"line": line, "reason": "amount must be positive"})
            continue
        payee = str(row.get("payee") or "")
        description = str(row.get("description") or "") or kind
        if kind == "contractor":
            code = settings.gusto_payee_map.get(normalize_text(payee))
            if not code:
                skipped.append(
                    {
                        "line": line,
                        "reason": "contractor payee is not in GUSTO_PAYEE_MAP",
                    }
                )
                continue
        elif kind in KIND_ACCOUNT:
            code = KIND_ACCOUNT[kind]
        else:
            skipped.append({"line": line, "reason": f"unknown kind {kind}"})
            continue
        expense = require_code(session, entity.id, code)
        external = str(row.get("external_id") or f"gusto:{when.isoformat()}:{line}")
        already = find_by_external(session, entity.id, "gusto", external)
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
        clear_targets.append((when, _clear_amount(row, amount)))
        if already is None:
            posted += 1
    ignored = clear_gusto_withdrawals(session, entity, clear_targets)
    session.flush()
    return {"posted": posted, "skipped": skipped, "ignored": ignored}


def import_gusto_csv(
    session: Session,
    entity: Entity,
    text: str,
    settings: Settings,
) -> dict:
    return import_gusto_rows(session, entity, parse_gusto_csv(text), settings)


def import_gusto(
    session: Session,
    entity: Entity,
    settings: Settings,
    *,
    text: str = "",
    payload: object = None,
) -> dict:
    if payload is None:
        payload = text
    elif text and isinstance(payload, dict) and not any(
        payload.get(key) for key in ("text", "csv", "rows", "payrolls", "runs", "payroll")
    ):
        payload = {**payload, "text": text}
    rows = parse_gusto_payload(payload)
    return import_gusto_rows(session, entity, rows, settings)
