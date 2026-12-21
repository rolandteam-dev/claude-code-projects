"""Authenticated Gusto payroll import and payroll-withdrawal clearing."""

from __future__ import annotations

from datetime import date

from fastapi.testclient import TestClient
from sqlalchemy import select

from ledger.api import app
from ledger.categorize.engine import categorize_txn
from ledger.config import load_settings
from ledger.db import get_session
from ledger.ingest.gusto import import_gusto
from ledger.models import JournalEntry, RawTxn, SourceAccount
from ledger.reports.pnl import TOTAL_EXPENSES, build_pnl
from ledger.seed import get_entity

TOKEN = "test-books-ingest-token"
CSV = (
    "date,amount,kind,payee,description,external_id\n"
    "2026-10-15,40.00,wages,,Regular Wages,gusto:run-1:wages\n"
    "2026-10-15,8.00,employer_tax,,Employer Taxes,gusto:run-1:tax\n"
    "2026-10-15,4.00,fee,,Gusto fee,gusto:run-1:fee\n"
)


def _client(session):
    def override():
        try:
            yield session
            session.commit()
        except Exception:
            session.rollback()
            raise

    app.dependency_overrides[get_session] = override
    return TestClient(app)


def _auth(token: str = TOKEN) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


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
    categorize_txn(session, txn)
    return txn


def test_gusto_import_requires_finance_token(session, monkeypatch):
    monkeypatch.setenv("BOOKS_API_TOKEN", TOKEN)
    client = _client(session)
    try:
        missing = client.post("/api/ingest/gusto", json={"text": CSV})
        assert missing.status_code == 401
        invalid = client.post("/api/ingest/gusto", json={"text": CSV}, headers=_auth("wrong-token"))
        assert invalid.status_code == 403
        monkeypatch.delenv("BOOKS_API_TOKEN", raising=False)
        unset = client.post("/api/ingest/gusto", json={"text": CSV}, headers=_auth())
        assert unset.status_code == 403
    finally:
        app.dependency_overrides.clear()


def test_gusto_csv_clears_matching_payroll_withdrawal_and_is_idempotent(session):
    entity = get_entity(session)
    wages = _raw(
        session,
        plaid_id="gusto-cash-wages",
        mask="6641",
        amount=4000,
        name="GUSTO NET",
        posted=date(2026, 10, 15),
    )
    taxes = _raw(
        session,
        plaid_id="gusto-cash-tax",
        mask="6641",
        amount=800,
        name="GUSTO TAX",
        posted=date(2026, 10, 15),
    )
    fee = _raw(
        session,
        plaid_id="gusto-cash-fee",
        mask="6641",
        amount=400,
        name="GUSTO FEE",
        posted=date(2026, 10, 16),
    )
    assert wages.status != "posted"
    first = import_gusto(session, entity, text=CSV, settings=load_settings())
    session.refresh(wages)
    session.refresh(taxes)
    session.refresh(fee)
    assert first["posted"] == 3
    assert first["ignored"] == 3
    assert wages.status == "ignored"
    assert taxes.status == "ignored"
    assert fee.status == "ignored"
    report = build_pnl(session, entity, "2026-10")
    assert report.totals[TOTAL_EXPENSES] == 5200
    second = import_gusto(session, entity, text=CSV, settings=load_settings())
    assert second["posted"] == 0
    assert second["ignored"] == 0
    assert session.query(JournalEntry).filter(JournalEntry.source == "gusto").count() == 3
    session.refresh(wages)
    assert wages.status == "ignored"


def test_gusto_json_api_payroll_posts_totals_and_clears_withdrawal(session, monkeypatch):
    monkeypatch.setenv("BOOKS_API_TOKEN", TOKEN)
    entity = get_entity(session)
    wages = _raw(
        session,
        plaid_id="gusto-cash-json-wages",
        mask="6641",
        amount=4000,
        name="GUSTO NET",
        posted=date(2026, 10, 16),
    )
    taxes = _raw(
        session,
        plaid_id="gusto-cash-json-tax",
        mask="6641",
        amount=800,
        name="GUSTO TAX",
        posted=date(2026, 10, 16),
    )
    fee = _raw(
        session,
        plaid_id="gusto-cash-json-fee",
        mask="6641",
        amount=400,
        name="GUSTO FEE",
        posted=date(2026, 10, 16),
    )
    session.commit()
    client = _client(session)
    payload = {
        "payrolls": [
            {
                "uuid": "synth-payroll-1",
                "check_date": "2026-10-15",
                "totals": {
                    "gross_pay": "40.00",
                    "employer_taxes": "8.00",
                    "company_debit": "52.00",
                },
                "fee": "4.00",
            }
        ]
    }
    try:
        first = client.post("/api/ingest/gusto", json=payload, headers=_auth())
        assert first.status_code == 200
        body = first.json()
        assert body["posted"] == 3
        assert body["ignored"] == 3
        session.refresh(wages)
        session.refresh(taxes)
        session.refresh(fee)
        assert wages.status == "ignored"
        assert taxes.status == "ignored"
        assert fee.status == "ignored"
        second = client.post("/api/ingest/gusto", json=payload, headers=_auth())
        assert second.status_code == 200
        assert second.json()["posted"] == 0
        report = build_pnl(session, entity, "2026-10")
        assert report.totals[TOTAL_EXPENSES] == 5200
    finally:
        app.dependency_overrides.clear()


def test_gusto_clears_separate_net_tax_and_contractor_withdrawals(session, monkeypatch):
    monkeypatch.setenv(
        "GUSTO_PAYEE_MAP",
        '{"Example Contractor":"exp.staff.contract"}',
    )
    entity = get_entity(session)
    csv = (
        "date,amount,kind,payee,description,external_id\n"
        "2026-08-13,3582.26,wages,,Gusto NET,gusto:aug13:net\n"
        "2026-08-13,1028.14,employer_tax,,Gusto TAX,gusto:aug13:tax\n"
        "2026-08-13,2500.00,contractor,Example Contractor,Gusto CND,gusto:aug13:cnd\n"
        "2026-08-13,2500.00,contractor,Example Contractor,Gusto CND twin,gusto:aug13:cnd-twin\n"
    )
    net = _raw(
        session,
        plaid_id="gusto-aug13-net",
        mask="6641",
        amount=358226,
        name="GUSTO NET",
        posted=date(2026, 8, 13),
    )
    tax = _raw(
        session,
        plaid_id="gusto-aug13-tax",
        mask="6641",
        amount=102814,
        name="GUSTO TAX",
        posted=date(2026, 8, 14),
    )
    contractor = _raw(
        session,
        plaid_id="gusto-aug13-cnd",
        mask="6641",
        amount=250000,
        name="GUSTO CND",
        posted=date(2026, 8, 13),
    )
    twin = _raw(
        session,
        plaid_id="gusto-aug13-cnd-twin",
        mask="6641",
        amount=250000,
        name="GUSTO CND",
        posted=date(2026, 8, 13),
    )
    combined = _raw(
        session,
        plaid_id="gusto-aug13-combined",
        mask="6641",
        amount=711040,
        name="GUSTO PAYROLL",
        posted=date(2026, 8, 13),
    )
    first = import_gusto(session, entity, text=csv, settings=load_settings())
    for txn in (net, tax, contractor, twin, combined):
        session.refresh(txn)
    assert first["posted"] == 4
    assert first["ignored"] == 4
    assert net.status == "ignored"
    assert tax.status == "ignored"
    assert contractor.status == "ignored"
    assert twin.status == "ignored"
    assert combined.status != "ignored"
    second = import_gusto(session, entity, text=csv, settings=load_settings())
    assert second["posted"] == 0
    assert second["ignored"] == 0
    session.refresh(contractor)
    session.refresh(twin)
    assert contractor.status == "ignored"
    assert twin.status == "ignored"
