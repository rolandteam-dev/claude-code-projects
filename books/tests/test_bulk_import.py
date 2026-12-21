"""Authenticated bulk import for Simple Numbers history and closings."""

from __future__ import annotations

from datetime import date
from pathlib import Path

from fastapi.testclient import TestClient
from sqlalchemy import select

from ledger.api import app
from ledger.db import get_session
from ledger.models import Closing, RawTxn, Rule, SourceAccount
from ledger.seed import get_entity

TOKEN = "test-books-ingest-token"
FIXTURES = Path(__file__).parent / "fixtures"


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


def _closing(**overrides):
    row = {
        "file_no": "MSR-2026-10-21",
        "property_address": "100 Synthetic Lane",
        "close_date": "2026-10-06",
        "side": "buyer",
        "stream": "team",
        "method": "journal",
        "gross": "10000.00",
        "lpt_fee": "195.00",
        "agent_name": "Agent Example",
        "agent_payout": "4000.00",
        "referral_kind": "zillow",
        "referral": "1500.00",
        "tc_fee": "300.00",
        "net": "4005.00",
    }
    row.update(overrides)
    return row


def test_sn_detail_bulk_requires_finance_token(session, monkeypatch):
    monkeypatch.setenv("BOOKS_API_TOKEN", TOKEN)
    client = _client(session)
    text = (FIXTURES / "sn_detail_2026_layout.txt").read_text()
    try:
        missing = client.post(
            "/api/ingest/sn-detail",
            json={"text": text, "month": "2026-10", "learn_history": True},
        )
        assert missing.status_code == 401
        invalid = client.post(
            "/api/ingest/sn-detail",
            json={"text": text, "month": "2026-10", "learn_history": True},
            headers=_auth("wrong-token"),
        )
        assert invalid.status_code == 403
    finally:
        app.dependency_overrides.clear()


def test_sn_detail_bulk_learns_and_recategorize_is_idempotent(session, monkeypatch):
    monkeypatch.setenv("BOOKS_API_TOKEN", TOKEN)
    entity = get_entity(session)
    source = session.scalar(
        select(SourceAccount).where(SourceAccount.mask == "3007", SourceAccount.alias.is_(False))
    )
    txn = RawTxn(
        entity_id=entity.id,
        source_account_id=source.id,
        plaid_txn_id="fin:synth-leadgen",
        posted_on=date(2026, 10, 5),
        amount_cents=76925,
        name="SYNTH LEADGEN CLEVELAND OH XXXX2009",
        merchant="SYNTH LEADGEN CLEVELAND OH XXXX2009",
        description="SYNTH LEADGEN CLEVELAND OH XXXX2009",
        pending=False,
        status="unreviewed",
    )
    session.add(txn)
    session.commit()
    client = _client(session)
    payload = {
        "month": "2025-04",
        "learn_history": True,
        "recategorize": True,
        "reports": [
            {"month": "2025-04", "text": (FIXTURES / "sn_detail_2025_layout.txt").read_text()},
            {"month": "2026-10", "text": (FIXTURES / "sn_detail_2026_layout.txt").read_text()},
        ],
    }
    try:
        first = client.post("/api/ingest/sn-detail", json=payload, headers=_auth())
        assert first.status_code == 200
        body = first.json()
        assert body["history_rules"] >= 1
        assert body["recategorized"] >= 1
        session.refresh(txn)
        assert txn.status in {"posted", "suggested"}
        rules_first = session.query(Rule).filter(Rule.source == "history").count()
        second = client.post("/api/ingest/sn-detail", json=payload, headers=_auth())
        assert second.status_code == 200
        assert session.query(Rule).filter(Rule.source == "history").count() == rules_first
    finally:
        app.dependency_overrides.clear()


def test_closings_bulk_upsert_is_idempotent(session, monkeypatch):
    monkeypatch.setenv("BOOKS_API_TOKEN", TOKEN)
    client = _client(session)
    payload = {"closings": [_closing(), _closing(file_no="MSR-2026-10-22", property_address="200 Synthetic Lane")]}
    try:
        missing = client.post("/api/ingest/closings", json=payload)
        assert missing.status_code == 401
        first = client.post("/api/ingest/closings", json=payload, headers=_auth())
        assert first.status_code == 200
        assert first.json()["upserted"] == 2
        assert session.query(Closing).count() == 2
        second = client.post("/api/ingest/closings", json=payload, headers=_auth())
        assert second.status_code == 200
        assert second.json()["upserted"] == 2
        assert session.query(Closing).count() == 2
        listed = client.get("/api/closings", headers=_auth())
        assert listed.status_code == 200
        files = {row["file_no"] for row in listed.json()["closings"]}
        assert files == {"MSR-2026-10-21", "MSR-2026-10-22"}
    finally:
        app.dependency_overrides.clear()
