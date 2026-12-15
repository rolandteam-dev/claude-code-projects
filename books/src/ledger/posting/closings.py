"""Commission journals.

October 2026 onward: one journal per closing (source `closing`).
August and September 2026 (and earlier): the same lines posted against the
bank deposit (source `split_deposit`). Both must satisfy

    gross + fee income - net deposit = every deduction

before anything is written. The bank deposit is the team's net cash.
"""

from __future__ import annotations

import re
from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from ledger.errors import BooksError, ClosingImbalance
from ledger.models import Closing, JournalEntry, RawTxn
from ledger.posting.journal import Leg, find_by_external, leg, post_entry, require_code

FILE_NO = re.compile(r"^MSR-\d{4}-\d{2}-\d{2,}$")
SIDES = {"buyer", "listing", "lease", "referral"}
STREAMS = {"team", "soi", "owner"}
METHODS = {"journal", "split_deposit"}
REFERRAL_KINDS = {"zillow", "other", "none"}

INCOME = {
    ("owner", "buyer"): "inc.owner.buyer",
    ("owner", "listing"): "inc.owner.listing",
    ("owner", "referral"): "inc.owner.referral",
    ("owner", "lease"): "inc.owner.lease",
    ("soi", "buyer"): "inc.soi.buyer",
    ("soi", "lease"): "inc.soi.lease",
    ("soi", "referral"): "inc.soi.referral",
    ("team", "buyer"): "inc.team.buyer",
    ("team", "listing"): "inc.team.listing",
    ("team", "referral"): "inc.team.referral",
}
FEE_INCOME = {"owner": "inc.owner.fees", "team": "inc.team.fees"}
AGENT = {
    ("soi", "buyer"): "cogs.soi.buyer",
    ("soi", "lease"): "cogs.soi.lease",
    ("soi", "referral"): "cogs.soi.referral",
    ("team", "buyer"): "cogs.team.buyer",
    ("team", "listing"): "cogs.team.listing",
    ("team", "referral"): "cogs.team.referral",
}
REFERRAL = {
    ("soi", "zillow"): "cogs.soi.referrals.zillow",
    ("team", "zillow"): "cogs.team.referrals.zillow",
    ("team", "other"): "cogs.team.referrals.other",
}


def deductions(closing: Closing) -> int:
    return (
        closing.lpt_fee_cents
        + closing.broker_commission_cents
        + closing.agent_payout_cents
        + closing.referral_cents
        + closing.tc_fee_cents
        + closing.bonus_cents
    )


def imbalance_cents(closing: Closing) -> int:
    """Zero when the journal will balance. Positive means income is short."""
    return (closing.gross_cents + closing.fee_income_cents - closing.net_cents) - deductions(
        closing
    )


def validate_shape(closing: Closing) -> None:
    if not FILE_NO.match(closing.file_no):
        raise BooksError("file number must look like MSR-YYYY-MM-NN")
    if closing.side not in SIDES:
        raise BooksError("side must be buyer, listing, lease, or referral")
    if closing.stream not in STREAMS:
        raise BooksError("stream must be team, soi, or owner")
    if closing.method not in METHODS:
        raise BooksError("method must be journal or split_deposit")
    if closing.referral_kind not in REFERRAL_KINDS:
        raise BooksError("referral kind must be zillow, other, or none")
    if not closing.property_address.strip():
        raise BooksError("property address is required")
    if (closing.stream, closing.side) not in INCOME:
        raise BooksError(
            f"{closing.stream} has no {closing.side} income account on this chart"
        )
    if closing.fee_income_cents and closing.stream not in FEE_INCOME:
        raise BooksError(f"{closing.stream} has no transaction-fee income account")
    if closing.agent_payout_cents and (closing.stream, closing.side) not in AGENT:
        raise BooksError(
            f"{closing.stream} {closing.side} has no agent-payout account; leave the payout at zero or change the stream"
        )
    if closing.referral_cents and closing.referral_kind == "none":
        raise BooksError("a referral amount needs kind zillow or other")
    if closing.referral_cents and (closing.stream, closing.referral_kind) not in REFERRAL:
        raise BooksError(
            f"{closing.stream} has no {closing.referral_kind} referral account"
        )
    for label, amount in (
        ("gross", closing.gross_cents),
        ("fee income", closing.fee_income_cents),
        ("transaction fee", closing.lpt_fee_cents),
        ("broker commission", closing.broker_commission_cents),
        ("agent payout", closing.agent_payout_cents),
        ("referral", closing.referral_cents),
        ("tc fee", closing.tc_fee_cents),
        ("bonus", closing.bonus_cents),
    ):
        if amount < 0:
            raise BooksError(f"{label} cannot be negative")


def validate_closing(closing: Closing) -> None:
    validate_shape(closing)
    gap = imbalance_cents(closing)
    if gap != 0:
        raise ClosingImbalance(
            f"gross + fee income - net does not equal deductions (off by {gap} cents)"
        )


def build_lines(session: Session, closing: Closing) -> list[Leg]:
    validate_closing(closing)
    entity_id = closing.entity_id
    memo = closing.property_address.strip()
    payee = closing.agent_name.strip()
    lines: list[Leg] = []
    income = require_code(session, entity_id, INCOME[(closing.stream, closing.side)])
    if closing.gross_cents:
        lines.append(leg(income, credit=closing.gross_cents, payee=payee, memo=memo))
    if closing.fee_income_cents:
        fee_income = require_code(session, entity_id, FEE_INCOME[closing.stream])
        lines.append(
            leg(fee_income, credit=closing.fee_income_cents, payee=payee, memo=memo)
        )
    if closing.lpt_fee_cents:
        lines.append(
            leg(
                require_code(session, entity_id, "cogs.broker.fee"),
                debit=closing.lpt_fee_cents,
                payee="LPT",
                memo=memo,
            )
        )
    if closing.broker_commission_cents:
        lines.append(
            leg(
                require_code(session, entity_id, "cogs.broker.commission"),
                debit=closing.broker_commission_cents,
                payee="LPT",
                memo=memo,
            )
        )
    if closing.agent_payout_cents:
        lines.append(
            leg(
                require_code(session, entity_id, AGENT[(closing.stream, closing.side)]),
                debit=closing.agent_payout_cents,
                payee=payee,
                memo=memo,
            )
        )
    if closing.referral_cents:
        lines.append(
            leg(
                require_code(
                    session, entity_id, REFERRAL[(closing.stream, closing.referral_kind)]
                ),
                debit=closing.referral_cents,
                payee=closing.referral_kind,
                memo=memo,
            )
        )
    if closing.tc_fee_cents:
        lines.append(
            leg(
                require_code(session, entity_id, "exp.staff.contract.tc"),
                debit=closing.tc_fee_cents,
                payee="Transaction Coordinator",
                memo=memo,
            )
        )
    if closing.bonus_cents:
        lines.append(
            leg(
                require_code(session, entity_id, "cogs.other.bonus"),
                debit=closing.bonus_cents,
                payee=payee,
                memo=memo,
            )
        )
    bank = require_code(session, entity_id, closing.funding_account_code)
    if closing.net_cents > 0:
        lines.append(leg(bank, debit=closing.net_cents, payee="LPT", memo=memo))
    elif closing.net_cents < 0:
        lines.append(leg(bank, credit=-closing.net_cents, payee="LPT", memo=memo))
    return lines


def preview(session: Session, closing: Closing) -> dict:
    gap = None
    error = ""
    lines: list[dict] = []
    try:
        built = build_lines(session, closing)
        lines = [
            {
                "account_code": line.account.code,
                "account_path": line.account.path,
                "debit_cents": line.debit_cents,
                "credit_cents": line.credit_cents,
            }
            for line in built
        ]
        gap = 0
    except ClosingImbalance as exc:
        gap = imbalance_cents(closing)
        error = str(exc)
    except BooksError as exc:
        error = str(exc)
    return {
        "balanced": gap == 0 and not error,
        "imbalance_cents": imbalance_cents(closing) if gap is None else gap,
        "error": error,
        "lines": lines,
    }


def post_closing(session: Session, closing: Closing) -> JournalEntry:
    if closing.status == "posted" and closing.journal_entry_id:
        existing = session.get(JournalEntry, closing.journal_entry_id)
        if existing is not None:
            return existing
    lines = build_lines(session, closing)
    source = "split_deposit" if closing.method == "split_deposit" else "closing"
    external_id = closing.file_no
    if closing.method == "split_deposit" and closing.raw_txn_id:
        raw = session.get(RawTxn, closing.raw_txn_id)
        if raw is not None:
            external_id = f"split:{raw.plaid_txn_id}"
    if closing.raw_txn_id:
        raw = session.get(RawTxn, closing.raw_txn_id)
        if raw is not None and raw.status == "posted":
            raise BooksError("that bank line is already posted; reverse it before linking")
        if raw is not None and raw.journal_entry_id:
            raise BooksError("that bank line is already linked to a journal")
    entry = post_entry(
        session,
        entity_id=closing.entity_id,
        entry_date=closing.close_date,
        memo=closing.property_address.strip(),
        num=closing.file_no,
        source=source,
        lines=lines,
        external_id=external_id,
    )
    closing.status = "posted"
    closing.journal_entry_id = entry.id
    if closing.raw_txn_id:
        raw = session.get(RawTxn, closing.raw_txn_id)
        if raw is not None:
            raw.status = "posted"
            raw.journal_entry_id = entry.id
    session.flush()
    return entry


def upsert_closing(session: Session, entity_id: int, fields: dict) -> Closing:
    file_no = str(fields["file_no"]).strip()
    row = session.scalar(
        select(Closing).where(Closing.entity_id == entity_id, Closing.file_no == file_no)
    )
    if row is not None and row.status == "posted":
        raise BooksError(f"{file_no} is already posted; reverse the journal to change it")
    if row is None:
        row = Closing(entity_id=entity_id, file_no=file_no, property_address="", close_date=date.today(), side="buyer", stream="team")
        session.add(row)
    row.property_address = str(fields["property_address"]).strip()
    close_date = fields["close_date"]
    if isinstance(close_date, str):
        year, month, day = close_date.split("-")
        close_date = date(int(year), int(month), int(day))
    row.close_date = close_date
    row.side = str(fields["side"]).strip().lower()
    row.stream = str(fields["stream"]).strip().lower()
    row.method = str(fields.get("method") or "journal").strip().lower()
    row.gross_cents = int(fields["gross_cents"])
    row.fee_income_cents = int(fields.get("fee_income_cents") or 0)
    row.lpt_fee_cents = int(fields.get("lpt_fee_cents") if fields.get("lpt_fee_cents") is not None else 19500)
    row.broker_commission_cents = int(fields.get("broker_commission_cents") or 0)
    row.agent_name = str(fields.get("agent_name") or "").strip()
    row.agent_payout_cents = int(fields.get("agent_payout_cents") or 0)
    row.referral_kind = str(fields.get("referral_kind") or "none").strip().lower()
    row.referral_cents = int(fields.get("referral_cents") or 0)
    row.tc_fee_cents = int(fields.get("tc_fee_cents") if fields.get("tc_fee_cents") is not None else 30000)
    row.bonus_cents = int(fields.get("bonus_cents") or 0)
    row.net_cents = int(fields["net_cents"])
    row.funding_account_code = str(fields.get("funding_account_code") or "bs.bank.8000")
    row.source_doc_url = str(fields.get("source_doc_url") or "")
    row.note = str(fields.get("note") or "")
    raw_txn_id = fields.get("raw_txn_id")
    row.raw_txn_id = int(raw_txn_id) if raw_txn_id else None
    row.status = "draft"
    session.flush()
    validate_shape(row)
    return row


def closing_public(closing: Closing) -> dict:
    return {
        "id": closing.id,
        "file_no": closing.file_no,
        "property_address": closing.property_address,
        "close_date": closing.close_date.isoformat(),
        "side": closing.side,
        "stream": closing.stream,
        "method": closing.method,
        "gross_cents": closing.gross_cents,
        "fee_income_cents": closing.fee_income_cents,
        "lpt_fee_cents": closing.lpt_fee_cents,
        "broker_commission_cents": closing.broker_commission_cents,
        "agent_name": closing.agent_name,
        "agent_payout_cents": closing.agent_payout_cents,
        "referral_kind": closing.referral_kind,
        "referral_cents": closing.referral_cents,
        "tc_fee_cents": closing.tc_fee_cents,
        "bonus_cents": closing.bonus_cents,
        "net_cents": closing.net_cents,
        "funding_account_code": closing.funding_account_code,
        "source_doc_url": closing.source_doc_url,
        "status": closing.status,
        "raw_txn_id": closing.raw_txn_id,
        "journal_entry_id": closing.journal_entry_id,
        "imbalance_cents": imbalance_cents(closing),
        "note": closing.note,
    }


def already_posted_external(session: Session, entity_id: int, external_id: str, source: str) -> bool:
    return find_by_external(session, entity_id, source, external_id) is not None
