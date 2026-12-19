"""External finance ingest. Posted rows upsert through the same path as Plaid."""

from __future__ import annotations

import re

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.categorize.engine import categorize_txn
from ledger.config import Settings, load_settings
from ledger.errors import BooksError
from ledger.ingest.plaid import upsert_plaid_txn
from ledger.models import Entity, RawTxn, SourceAccount

_INSTITUTIONS = {
    "wellsfargo": "Wells Fargo",
    "wf": "Wells Fargo",
    "wells": "Wells Fargo",
    "americanexpress": "American Express",
    "amex": "American Express",
}

_FINAL_SKIP_CATEGORIZE = {"posted", "matched", "ignored", "removed", "conflict"}


def normalize_institution(value: object) -> str | None:
    text = str(value or "").strip()
    if not text:
        return None
    key = re.sub(r"[^a-z]", "", text.lower())
    return _INSTITUTIONS.get(key, text)


def last4(value: object) -> str | None:
    text = str(value or "").strip()
    if not text:
        return None
    digits = re.sub(r"\D", "", text)
    if len(digits) >= 4:
        return digits[-4:]
    return text[-4:] if len(text) >= 4 else text


def finance_txn_id(value: object) -> str:
    raw = str(value or "").strip()
    if not raw:
        raise BooksError("external_id is required")
    if raw.startswith("fin:"):
        return raw[:120]
    return f"fin:{raw}"[:120]


def dollars_from_cents(cents: int) -> str:
    sign = "-" if cents < 0 else ""
    whole, frac = divmod(abs(int(cents)), 100)
    return f"{sign}{whole}.{frac:02d}"


def _amount_cents(row: dict) -> int:
    if "amount_cents" not in row or row.get("amount_cents") is None:
        raise BooksError("amount_cents is required")
    value = row["amount_cents"]
    if isinstance(value, bool):
        raise BooksError("amount_cents must be an integer")
    if isinstance(value, int):
        return value
    if isinstance(value, str) and re.fullmatch(r"-?\d+", value.strip()):
        return int(value.strip())
    raise BooksError("amount_cents must be an integer")


def iter_finance_rows(payload: dict) -> list[dict]:
    if not isinstance(payload, dict):
        raise BooksError("JSON object required")
    rows: list[dict] = []
    for account in payload.get("accounts") or []:
        if not isinstance(account, dict):
            raise BooksError("each account must be an object")
        institution = account.get("institution")
        mask = account.get("mask")
        for txn in account.get("transactions") or []:
            if not isinstance(txn, dict):
                raise BooksError("each transaction must be an object")
            merged = dict(txn)
            if not merged.get("institution"):
                merged["institution"] = institution
            if not merged.get("mask"):
                merged["mask"] = mask
            rows.append(merged)
    for txn in payload.get("transactions") or []:
        if not isinstance(txn, dict):
            raise BooksError("each transaction must be an object")
        rows.append(dict(txn))
    if not rows and "accounts" not in payload and "transactions" not in payload:
        raise BooksError("pass transactions or accounts")
    return rows


def match_source(
    session: Session, entity_id: int, institution: object, mask: object
) -> SourceAccount | None:
    mask4 = last4(mask)
    if not mask4:
        return None
    rows = list(
        session.scalars(
            select(SourceAccount).where(
                SourceAccount.entity_id == entity_id,
                SourceAccount.mask == mask4,
                SourceAccount.in_scope.is_(True),
            )
        )
    )
    wanted = normalize_institution(institution)
    if wanted:
        rows = [row for row in rows if row.institution == wanted]
    if len(rows) == 1:
        return rows[0]
    return None


def _plaid_shaped(row: dict) -> dict:
    external = row.get("external_id") or row.get("id")
    name = str(row.get("name") or row.get("merchant_name") or "")[:300]
    merchant = str(row.get("merchant_name") or name)[:300]
    category = str(row.get("category") or "").strip()
    description = str(row.get("description") or name)
    if category and category not in description:
        description = f"{description} [{category}]".strip()
    return {
        "transaction_id": finance_txn_id(external),
        "pending": False,
        "amount": dollars_from_cents(_amount_cents(row)),
        "date": row.get("date"),
        "authorized_date": row.get("authorized_date") or row.get("date"),
        "name": name,
        "merchant_name": merchant,
        "original_description": description[:2000],
    }


def ingest_finance(
    session: Session,
    entity: Entity,
    payload: dict,
    settings: Settings | None = None,
) -> dict[str, int]:
    settings = settings or load_settings()
    inserted = 0
    updated = 0
    skipped_pending = 0
    skipped_unmatched = 0
    conflicts = 0
    for raw in iter_finance_rows(payload):
        if raw.get("pending") is True:
            skipped_pending += 1
            continue
        source = match_source(session, entity.id, raw.get("institution"), raw.get("mask"))
        if source is None:
            skipped_unmatched += 1
            continue
        if not raw.get("date"):
            raise BooksError("date is required")
        shaped = _plaid_shaped(raw)
        existing = session.scalar(
            select(RawTxn.id).where(
                RawTxn.entity_id == entity.id,
                RawTxn.plaid_txn_id == shaped["transaction_id"],
            )
        )
        row = upsert_plaid_txn(
            session,
            entity_id=entity.id,
            source=source,
            txn=shaped,
            sync_start=None,
        )
        if row is None:
            skipped_unmatched += 1
            continue
        if row.status == "conflict":
            conflicts += 1
        elif existing is None:
            inserted += 1
        else:
            updated += 1
        if row.status not in _FINAL_SKIP_CATEGORIZE:
            categorize_txn(session, row, settings)
    session.flush()
    return {
        "inserted": inserted,
        "updated": updated,
        "skipped_pending": skipped_pending,
        "skipped_unmatched": skipped_unmatched,
        "conflicts": conflicts,
    }
