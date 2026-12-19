"""Synthetic finance ingest only. No live bank rows, tokens, or client names."""

from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy import select

from ledger.api import app
from ledger.db import get_session
from ledger.models import JournalEntry, RawTxn, SourceAccount
from ledger.seed import get_entity, seed

TOKEN = "test-books-ingest-token"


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


def _txn(**overrides):
    row = {
        "external_id": "fin:synth-1",
        "institution": "Wells Fargo",
        "mask": "8000",
        "date": "2026-10-03",
        "amount_cents": 425,
        "name": "STARBUCKS",
        "merchant_name": "Starbucks",
        "category": "Food and Drink",
        "pending": False,
    }
    row.update(overrides)
    return row


def test_finance_ingest_rejects_when_token_unset(session, monkeypatch):
    monkeypatch.delenv("BOOKS_API_TOKEN", raising=False)
    client = _client(session)
    try:
        response = client.post("/api/ingest/finance", json={"transactions": [_txn()]})
        assert response.status_code == 403
        assert session.query(RawTxn).count() == 0
    finally:
        app.dependency_overrides.clear()


def test_finance_ingest_rejects_missing_and_invalid_bearer(session, monkeypatch):
    monkeypatch.setenv("BOOKS_API_TOKEN", TOKEN)
    client = _client(session)
    try:
        missing = client.post("/api/ingest/finance", json={"transactions": [_txn()]})
        assert missing.status_code == 401
        invalid = client.post(
            "/api/ingest/finance",
            json={"transactions": [_txn()]},
            headers=_auth("wrong-token"),
        )
        assert invalid.status_code == 403
        assert session.query(RawTxn).count() == 0
    finally:
        app.dependency_overrides.clear()


def test_finance_ingest_skips_pending_and_is_idempotent(session, monkeypatch):
    monkeypatch.setenv("BOOKS_API_TOKEN", TOKEN)
    client = _client(session)
    payload = {
        "transactions": [
            _txn(),
            _txn(external_id="fin:pending-1", pending=True, name="PENDING CAFE"),
        ]
    }
    try:
        first = client.post("/api/ingest/finance", json=payload, headers=_auth())
        assert first.status_code == 200
        body = first.json()
        assert body["inserted"] == 1
        assert body["skipped_pending"] == 1
        assert body["skipped_unmatched"] == 0
        assert body["conflicts"] == 0
        assert session.query(RawTxn).count() == 1
        stored = session.scalar(select(RawTxn).where(RawTxn.plaid_txn_id == "fin:synth-1"))
        assert stored is not None
        assert stored.pending is False
        assert stored.amount_cents == 425

        second = client.post("/api/ingest/finance", json=payload, headers=_auth())
        assert second.status_code == 200
        again = second.json()
        assert again["inserted"] == 0
        assert again["skipped_pending"] == 1
        assert session.query(RawTxn).count() == 1
        assert session.query(RawTxn).filter(RawTxn.plaid_txn_id == "fin:synth-1").count() == 1
    finally:
        app.dependency_overrides.clear()


def test_finance_ingest_matches_accounts_including_new_wells_and_amex_alias(session, monkeypatch):
    monkeypatch.setenv("BOOKS_API_TOKEN", TOKEN)
    seed(session)
    session.commit()
    client = _client(session)
    payload = {
        "accounts": [
            {
                "institution": "Wells Fargo",
                "mask": "1465",
                "transactions": [
                    _txn(external_id="synth-1465", mask=None, institution=None, name="SYNTHETIC CHECK 1465")
                ],
            },
            {
                "institution": "WF",
                "mask": "3105",
                "transactions": [
                    _txn(external_id="fin:synth-3105", mask=None, institution=None, name="SYNTHETIC CHECK 3105")
                ],
            },
            {
                "institution": "Wells Fargo",
                "mask": "3091",
                "transactions": [
                    _txn(external_id="synth-3091", mask="3091", name="SYNTHETIC CHECK 3091")
                ],
            },
            {
                "institution": "Wells Fargo",
                "mask": "5166",
                "transactions": [
                    _txn(external_id="synth-5166", mask="xxxx5166", name="SYNTHETIC CARD 5166")
                ],
            },
            {
                "institution": "American Express",
                "mask": "2009",
                "transactions": [
                    _txn(
                        external_id="synth-2009",
                        institution="Amex",
                        mask="2009",
                        name="SYNTHETIC AMEX ALIAS",
                    )
                ],
            },
            {
                "institution": "Wells Fargo",
                "mask": "9999",
                "transactions": [_txn(external_id="synth-9999", mask="9999", name="UNMATCHED BANK")],
            },
        ]
    }
    try:
        response = client.post("/api/ingest/finance", json=payload, headers=_auth())
        assert response.status_code == 200
        body = response.json()
        assert body["inserted"] == 5
        assert body["skipped_unmatched"] == 1
        masks = {
            row.source_account.mask
            for row in session.scalars(select(RawTxn)).unique()
        }
        assert masks == {"1465", "3105", "3091", "5166", "2009"}
        amex = session.scalar(select(RawTxn).where(RawTxn.plaid_txn_id == "fin:synth-2009"))
        assert amex is not None
        source = session.get(SourceAccount, amex.source_account_id)
        assert source is not None
        assert source.mask == "2009"
        assert source.alias is True
        entity = get_entity(session)
        seeded = {
            row.mask
            for row in session.scalars(
                select(SourceAccount).where(SourceAccount.entity_id == entity.id)
            )
        }
        assert {"1465", "3105", "3091", "5166"} <= seeded
    finally:
        app.dependency_overrides.clear()


def test_finance_ingest_flags_amount_conflict_without_rewriting_journal(session, monkeypatch):
    monkeypatch.setenv("BOOKS_API_TOKEN", TOKEN)
    client = _client(session)
    try:
        first = client.post(
            "/api/ingest/finance",
            json={"transactions": [_txn(external_id="synth-conflict")]},
            headers=_auth(),
        )
        assert first.status_code == 200
        stored = session.scalar(select(RawTxn).where(RawTxn.plaid_txn_id == "fin:synth-conflict"))
        assert stored is not None
        assert stored.status == "posted"
        journal_id = stored.journal_entry_id
        assert journal_id is not None
        journal_count = session.query(JournalEntry).count()

        conflict = client.post(
            "/api/ingest/finance",
            json={"transactions": [_txn(external_id="synth-conflict", amount_cents=999)]},
            headers=_auth(),
        )
        assert conflict.status_code == 200
        assert conflict.json()["conflicts"] == 1
        assert conflict.json()["inserted"] == 0
        session.refresh(stored)
        assert stored.status == "conflict"
        assert stored.journal_entry_id == journal_id
        assert session.query(JournalEntry).count() == journal_count
        entry = session.get(JournalEntry, journal_id)
        assert entry is not None
        assert entry.reversed_by_id is None
    finally:
        app.dependency_overrides.clear()
