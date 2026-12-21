"""Bulk closing import. Upserts by file number and leaves posted journals unchanged."""

from __future__ import annotations

import csv
import io

from sqlalchemy.orm import Session

from ledger.errors import BooksError
from ledger.models import Closing, Entity
from ledger.money import parse_dollars
from ledger.posting.closings import post_closing, upsert_closing

_DOLLAR_FIELDS = (
    "gross",
    "fee_income",
    "lpt_fee",
    "broker_commission",
    "agent_payout",
    "referral",
    "tc_fee",
    "bonus",
    "net",
)


def _as_cents(row: dict, key: str) -> int | None:
    cents_key = f"{key}_cents"
    if cents_key in row and row[cents_key] not in (None, ""):
        return int(row[cents_key])
    if key in row and row[key] not in (None, ""):
        return parse_dollars(str(row[key]))
    return None


def normalize_closing_row(row: dict) -> dict:
    fields = dict(row)
    for key in _DOLLAR_FIELDS:
        cents = _as_cents(fields, key)
        fields.pop(key, None)
        if cents is not None:
            fields[f"{key}_cents"] = cents
    if "gross_cents" not in fields or "net_cents" not in fields:
        raise BooksError("each closing needs gross and net")
    return fields


def parse_closings_csv(text: str) -> list[dict]:
    reader = csv.DictReader(io.StringIO(text))
    if not reader.fieldnames:
        raise BooksError("CSV needs a header row")
    return [dict(row) for row in reader]


def import_closings(
    session: Session,
    entity: Entity,
    rows: list[dict],
    *,
    post: bool = False,
) -> dict:
    upserted: list[str] = []
    skipped_posted: list[str] = []
    posted: list[str] = []
    for raw in rows:
        fields = normalize_closing_row(raw)
        file_no = str(fields.get("file_no") or "").strip()
        existing = None
        if file_no:
            from sqlalchemy import select

            existing = session.scalar(
                select(Closing).where(Closing.entity_id == entity.id, Closing.file_no == file_no)
            )
        if existing is not None and existing.status == "posted":
            skipped_posted.append(file_no)
            continue
        closing = upsert_closing(session, entity.id, fields)
        upserted.append(closing.file_no)
        if post:
            post_closing(session, closing)
            posted.append(closing.file_no)
    session.flush()
    return {
        "upserted": len(upserted),
        "file_nos": upserted,
        "skipped_posted": skipped_posted,
        "posted": posted,
    }
