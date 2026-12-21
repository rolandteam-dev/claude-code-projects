"""History matching for short bank-feed merchant names. Synthetic rows only."""

from __future__ import annotations

from datetime import date

from sqlalchemy import select

from ledger.categorize.engine import categorize_txn
from ledger.models import RawTxn, Rule, SourceAccount
from ledger.seed import account_by_code, get_entity


def _raw(session, *, plaid_id, mask, amount, name, posted):
    source = session.scalar(
        select(SourceAccount).where(SourceAccount.mask == mask, SourceAccount.alias.is_(False))
    )
    txn = RawTxn(
        entity_id=source.entity_id,
        source_account_id=source.id,
        plaid_txn_id=plaid_id,
        posted_on=posted,
        amount_cents=amount,
        name=name,
        merchant=name,
        description=name,
        pending=False,
        status="unreviewed",
    )
    session.add(txn)
    session.flush()
    return txn


def _history(session, entity_id, merchant_key, account_id, hits=3):
    row = Rule(
        entity_id=entity_id,
        source="history",
        merchant_key=merchant_key,
        pattern=merchant_key,
        priority=60,
        hits=hits,
        auto_post=True,
        active=True,
        account_id=account_id,
        note="Learned from a P&L detail export",
    )
    session.add(row)
    session.flush()
    return row


def test_short_bank_merchants_match_long_simple_numbers_history(session):
    entity = get_entity(session)
    supplies = account_by_code(session, entity.id, "exp.oh.sup.supplies")
    meals = account_by_code(session, entity.id, "exp.lead.ent.meals")
    _history(session, entity.id, "STAPLES 01234 LAS VEGAS NV", supplies.id)
    _history(session, entity.id, "SQ SYNTH CAFE HENDERSON NV", meals.id)

    staples = _raw(
        session,
        plaid_id="fin:staples",
        mask="2174",
        amount=4210,
        name="STAPLES",
        posted=date(2026, 10, 8),
    )
    cafe = _raw(
        session,
        plaid_id="fin:synth-cafe",
        mask="2174",
        amount=1875,
        name="SYNTH CAFE",
        posted=date(2026, 10, 9),
    )
    staples_suggestion = categorize_txn(session, staples)
    cafe_suggestion = categorize_txn(session, cafe)

    assert staples.status == "posted"
    assert staples_suggestion.source == "history"
    assert staples_suggestion.account_id == supplies.id
    assert cafe.status == "posted"
    assert cafe_suggestion.source == "history"
    assert cafe_suggestion.account_id == meals.id


def test_ambiguous_history_merchants_stay_in_review(session):
    entity = get_entity(session)
    wages = account_by_code(session, entity.id, "exp.staff.sal.mm.wages")
    taxes = account_by_code(session, entity.id, "exp.staff.ben.taxes.er")
    fees = account_by_code(session, entity.id, "exp.staff.ben.processing")
    dues = account_by_code(session, entity.id, "exp.oh.edu.dues")
    supplies = account_by_code(session, entity.id, "exp.oh.sup.supplies")
    income = account_by_code(session, entity.id, "oi.other")
    warranty = account_by_code(session, entity.id, "oi.warranty")

    _history(session, entity.id, "GUSTO PAYROLL WAGES", wages.id)
    _history(session, entity.id, "GUSTO TAX 99881", taxes.id)
    _history(session, entity.id, "GUSTO FEE 11223", fees.id)
    _history(session, entity.id, "NMLS RENEWAL NV", dues.id)
    _history(session, entity.id, "NMLS COURSE MATERIALS", supplies.id)
    _history(session, entity.id, "MOBILE DEPOSIT CLIENT REFUND", income.id)
    _history(session, entity.id, "MOBILE DEPOSIT WARRANTY CHECK", warranty.id)

    gusto = _raw(
        session,
        plaid_id="fin:gusto-ambiguous",
        mask="8000",
        amount=520000,
        name="GUSTO",
        posted=date(2026, 10, 15),
    )
    nmls = _raw(
        session,
        plaid_id="fin:nmls-ambiguous",
        mask="8000",
        amount=15000,
        name="NMLS",
        posted=date(2026, 10, 16),
    )
    deposit = _raw(
        session,
        plaid_id="fin:mobile-ambiguous",
        mask="8000",
        amount=-25000,
        name="MOBILE DEPOSIT",
        posted=date(2026, 10, 17),
    )

    gusto_suggestion = categorize_txn(session, gusto)
    nmls_suggestion = categorize_txn(session, nmls)
    deposit_suggestion = categorize_txn(session, deposit)

    assert gusto.status != "posted"
    assert nmls.status != "posted"
    assert deposit.status != "posted"
    assert gusto_suggestion.auto_posted is False
    assert nmls_suggestion.auto_posted is False
    assert deposit_suggestion.auto_posted is False
    assert "conflict" in (gusto_suggestion.rationale or "").lower() or "review" in (
        gusto_suggestion.rationale or ""
    ).lower()


def test_zillow_and_zillow_agent_solutio_post_to_follow_up_boss(session):
    entity = get_entity(session)
    fub = account_by_code(session, entity.id, "exp.oh.comm.web.fub")
    zillow_leads = account_by_code(session, entity.id, "exp.lead.ads.ilg.zillow")

    short = _raw(
        session,
        plaid_id="fin:zillow-short",
        mask="3007",
        amount=49900,
        name="ZILLOW",
        posted=date(2026, 10, 12),
    )
    truncated = _raw(
        session,
        plaid_id="fin:zillow-truncated",
        mask="3007",
        amount=49900,
        name="ZILLOW AGENT SOLUTIO",
        posted=date(2026, 10, 13),
    )
    statement = _raw(
        session,
        plaid_id="fin:zillow-statement",
        mask="3007",
        amount=49900,
        name="V ZILLOW AGENT SOLUTIO SEATTLE WA XXXX3007",
        posted=date(2026, 10, 14),
    )
    fub_name = _raw(
        session,
        plaid_id="fin:fub",
        mask="3007",
        amount=49900,
        name="FOLLOW UP BOSS",
        posted=date(2026, 10, 15),
    )

    for txn in (short, truncated, statement, fub_name):
        suggestion = categorize_txn(session, txn)
        assert txn.status == "posted", txn.name
        assert suggestion.account_id == fub.id, txn.name
        assert suggestion.account_id != zillow_leads.id
