"""Synthetic data for local review. No live bank rows and no client names."""

from __future__ import annotations

from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.categorize.engine import categorize_txn
from ledger.models import Closing, Entity, RawTxn, SourceAccount
from ledger.posting.closings import post_closing, upsert_closing


def _source(session: Session, entity_id: int, mask: str) -> SourceAccount:
    row = session.scalar(
        select(SourceAccount).where(
            SourceAccount.entity_id == entity_id,
            SourceAccount.mask == mask,
            SourceAccount.alias.is_(False),
        )
    )
    if row is None:
        raise RuntimeError(f"missing source {mask}")
    return row


def _add(
    session: Session,
    entity: Entity,
    *,
    plaid_id: str,
    mask: str,
    amount_cents: int,
    name: str,
    posted_on: date,
    description: str = "",
) -> RawTxn:
    existing = session.scalar(
        select(RawTxn).where(RawTxn.entity_id == entity.id, RawTxn.plaid_txn_id == plaid_id)
    )
    if existing is not None:
        return existing
    source = _source(session, entity.id, mask)
    txn = RawTxn(
        entity_id=entity.id,
        source_account_id=source.id,
        plaid_txn_id=plaid_id,
        posted_on=posted_on,
        amount_cents=amount_cents,
        name=name,
        merchant=name,
        description=description or name,
        pending=False,
        status="unreviewed",
    )
    session.add(txn)
    session.flush()
    categorize_txn(session, txn)
    return txn


def load_demo(session: Session, entity: Entity) -> dict:
    starbucks = _add(
        session,
        entity,
        plaid_id="demo-starbucks",
        mask="2174",
        amount_cents=1250,
        name="STARBUCKS STORE 12",
        posted_on=date(2026, 10, 3),
    )
    ads = _add(
        session,
        entity,
        plaid_id="demo-ads",
        mask="8000",
        amount_cents=10000,
        name="GOOGLE *ADS",
        posted_on=date(2026, 10, 4),
    )
    unknown = _add(
        session,
        entity,
        plaid_id="demo-unknown",
        mask="8000",
        amount_cents=4000,
        name="UNKNOWN MERCHANT LLC",
        posted_on=date(2026, 10, 5),
    )
    deposit = _add(
        session,
        entity,
        plaid_id="demo-lpt",
        mask="8000",
        amount_cents=-400500,
        name="LPT REALTY LLC",
        description="LPT REALTY LLC 100 Synthetic Lane",
        posted_on=date(2026, 10, 6),
    )
    transfer = _add(
        session,
        entity,
        plaid_id="demo-xfer",
        mask="8000",
        amount_cents=5000,
        name="ONLINE TRANSFER TO 5283",
        posted_on=date(2026, 10, 7),
    )
    existing = session.scalar(
        select(Closing).where(Closing.entity_id == entity.id, Closing.file_no == "MSR-2026-10-01")
    )
    if existing is not None and existing.status == "posted":
        closing = existing
    else:
        closing = upsert_closing(
            session,
            entity.id,
            {
                "file_no": "MSR-2026-10-01",
                "property_address": "100 Synthetic Lane",
                "close_date": "2026-10-06",
                "side": "buyer",
                "stream": "team",
                "method": "journal",
                "gross_cents": 1_000_000,
                "lpt_fee_cents": 19_500,
                "agent_name": "Agent Example",
                "agent_payout_cents": 400_000,
                "referral_kind": "zillow",
                "referral_cents": 150_000,
                "tc_fee_cents": 30_000,
                "net_cents": 400_500,
                "raw_txn_id": deposit.id,
            },
        )
        if closing.status != "posted":
            post_closing(session, closing)
    session.flush()
    return {
        "transactions": [starbucks.id, ads.id, unknown.id, deposit.id, transfer.id],
        "closing_id": closing.id,
    }
