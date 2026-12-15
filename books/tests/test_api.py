from fastapi.testclient import TestClient

from ledger.api import app
from ledger.db import get_session


def test_review_api_filters_and_confirms(session, monkeypatch):
    monkeypatch.setenv("BOOKS_ALLOW_DEMO", "1")

    def override():
        try:
            yield session
            session.commit()
        except Exception:
            session.rollback()
            raise

    app.dependency_overrides[get_session] = override
    try:
        client = TestClient(app)
        assert client.get("/api/health").json()["ok"] is True
        assert client.post("/api/dev/demo").status_code == 200
        suggested = client.get("/api/transactions", params={"month": "2026-10", "status": "suggested"})
        assert suggested.status_code == 200
        unknown = next(row for row in suggested.json()["transactions"] if "UNKNOWN" in row["merchant"])
        assert unknown["suggestion"]["kind"] == "ask"
        decided = client.post(
            f"/api/transactions/{unknown['id']}/decide",
            json={"account_code": "exp.oh.sup.supplies", "create_rule": True, "bulk": False},
        )
        assert decided.status_code == 200
        again = client.get("/api/transactions", params={"month": "2026-10", "q": "UNKNOWN"})
        confirmed = again.json()["transactions"][0]
        assert confirmed["status"] == "posted"
        assert confirmed["suggestion"]["rationale"].startswith("Confirmed to")
        pnl = client.get("/api/reports/pnl", params={"month": "2026-10"})
        assert pnl.status_code == 200
        assert pnl.json()["totals"]["Total Income"] == 1_000_000
        preview = client.post(
            "/api/closings/preview",
            json={
                "file_no": "MSR-2026-10-02",
                "property_address": "200 Synthetic Lane",
                "close_date": "2026-10-12",
                "side": "buyer",
                "stream": "team",
                "gross_cents": 100000,
                "lpt_fee_cents": 19500,
                "agent_payout_cents": 0,
                "referral_cents": 0,
                "tc_fee_cents": 0,
                "net_cents": 50000,
            },
        )
        assert preview.status_code == 200
        assert preview.json()["balanced"] is False
        closed = client.post("/api/periods/2026-10", json={"status": "closed"})
        assert closed.status_code == 200
        locked = client.post("/api/periods/2026-10", json={"status": "open"})
        assert locked.status_code == 400
    finally:
        app.dependency_overrides.clear()
