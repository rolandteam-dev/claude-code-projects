"""Synthetic P&L review fixtures. No live ledger amounts or client files."""

from __future__ import annotations

from datetime import date

from fastapi.testclient import TestClient
from sqlalchemy import select

from ledger.api import app
from ledger.db import get_session
from ledger.models import AgentRoster
from ledger.posting.journal import leg, post_entry
from ledger.reports.pnl_review import (
    benchmarks_for,
    build_narrative,
    build_pnl_review,
    data_readiness,
    BucketSet,
)
from ledger.roster import (
    CONFIRMED_ROSTER,
    NON_AGENT_NAMES,
    UNCONFIRMED_AGENTS,
    seed_roster,
    upsert_agent,
)
from ledger.seed import account_by_code, get_entity, seed


AS_OF = "2026-10-31"


def _post(session, entity, *, on, num, lines):
    post_entry(
        session,
        entity_id=entity.id,
        entry_date=on,
        memo=num,
        num=num,
        source="manual",
        lines=lines,
        external_id=num,
    )


def _books(session):
    entity = get_entity(session)
    income = account_by_code(session, entity.id, "inc.team.buyer")
    soi_income = account_by_code(session, entity.id, "inc.soi.buyer")
    uncat = account_by_code(session, entity.id, "inc.uncat")
    splits = account_by_code(session, entity.id, "cogs.team.buyer")
    soi_splits = account_by_code(session, entity.id, "cogs.soi.buyer")
    referral = account_by_code(session, entity.id, "cogs.team.referrals.zillow")
    broker = account_by_code(session, entity.id, "cogs.broker.fee")
    lead = account_by_code(session, entity.id, "exp.lead.ads.general")
    people = account_by_code(session, entity.id, "exp.staff.contract.ops")
    owner = account_by_code(session, entity.id, "exp.staff.sal.mm.wages")
    overhead = account_by_code(session, entity.id, "exp.oh.occ.rent")
    flip = account_by_code(session, entity.id, "oi.flip")
    bank = account_by_code(session, entity.id, "bs.bank.8000")
    return {
        "entity": entity,
        "income": income,
        "soi_income": soi_income,
        "uncat": uncat,
        "splits": splits,
        "soi_splits": soi_splits,
        "referral": referral,
        "broker": broker,
        "lead": lead,
        "people": people,
        "owner": owner,
        "overhead": overhead,
        "flip": flip,
        "bank": bank,
    }


def _ready_month(session, accts, *, referral_cents=8_000, uncat_cents=0, cos=True):
    entity = accts["entity"]
    bank = accts["bank"]
    income_cents = 100_000
    _post(
        session,
        entity,
        on=date(2026, 10, 6),
        num="REV-CORE",
        lines=[
            leg(bank, debit=income_cents, payee="Martine Goldberg"),
            leg(accts["income"], credit=income_cents, payee="Martine Goldberg"),
        ],
    )
    if uncat_cents:
        _post(
            session,
            entity,
            on=date(2026, 10, 7),
            num="REV-UNCAT",
            lines=[
                leg(bank, debit=uncat_cents),
                leg(accts["uncat"], credit=uncat_cents),
            ],
        )
    if cos:
        _post(
            session,
            entity,
            on=date(2026, 10, 6),
            num="COS-CORE",
            lines=[
                leg(accts["splits"], debit=40_000, payee="Martine Goldberg"),
                leg(accts["referral"], debit=referral_cents, payee="zillow"),
                leg(accts["broker"], debit=6_000, payee="LPT"),
                leg(bank, credit=40_000 + referral_cents + 6_000),
            ],
        )
    _post(
        session,
        entity,
        on=date(2026, 10, 8),
        num="OPEX",
        lines=[
            leg(accts["lead"], debit=10_000),
            leg(accts["people"], debit=8_000),
            leg(accts["owner"], debit=12_000, payee="Mike Roland"),
            leg(accts["overhead"], debit=9_000),
            leg(bank, credit=39_000),
        ],
    )
    _post(
        session,
        entity,
        on=date(2026, 10, 9),
        num="FLIP",
        lines=[
            leg(bank, debit=5_000),
            leg(accts["flip"], credit=5_000),
        ],
    )


def test_seed_roster_is_idempotent_and_skips_unconfirmed_and_ops(session):
    entity = get_entity(session)
    rows = list(session.scalars(select(AgentRoster)))
    names = {row.name for row in rows}
    core = [row for row in rows if row.segment == "core"]
    soi = [row for row in rows if row.segment == "soi"]
    assert {spec["name"] for spec in CONFIRMED_ROSTER} <= names
    assert len(core) == 13
    assert len(soi) == 9
    tatiana = session.scalar(select(AgentRoster).where(AgentRoster.name == "Tatiana Davies"))
    assert tatiana is not None
    assert tatiana.segment == "core"
    assert tatiana.active is True
    assert tatiana.historical is False
    for skipped in UNCONFIRMED_AGENTS + NON_AGENT_NAMES + ("Jamie Zahorobsky",):
        assert skipped not in names
    assert session.scalar(select(AgentRoster).where(AgentRoster.name == "Fred Ocon")) is None
    mike = session.scalar(select(AgentRoster).where(AgentRoster.name == "Mike Roland"))
    assert mike is not None
    upsert_agent(
        session,
        entity.id,
        {"name": "Mike Roland", "segment": "core", "aliases": ["M. Roland"], "note": "edited"},
        agent_id=mike.id,
    )
    session.add(
        AgentRoster(
            entity_id=entity.id,
            name="Jamie Zahorobsky",
            aliases="",
            segment="soi",
            active=False,
            historical=True,
            note="Inactive/historical SOI",
        )
    )
    session.add(
        AgentRoster(
            entity_id=entity.id,
            name="Fred Ocon",
            aliases="",
            segment="core",
            active=True,
            historical=False,
            note="",
        )
    )
    session.flush()
    seed_roster(session, entity.id)
    seed(session)
    again = session.scalar(select(AgentRoster).where(AgentRoster.name == "Mike Roland"))
    assert again is not None
    assert again.note == "edited"
    assert "M. Roland" in again.aliases
    leftover = {row.name for row in session.scalars(select(AgentRoster))}
    assert "Jamie Zahorobsky" not in leftover
    assert "Fred Ocon" not in leftover
    assert "Tyler Malkou" not in leftover
    assert session.query(AgentRoster).count() == len(CONFIRMED_ROSTER)
    assert len(CONFIRMED_ROSTER) == 22


def test_tax_vs_business_adjustments_and_123_buckets(session):
    accts = _books(session)
    _ready_month(session, accts)
    review = build_pnl_review(
        session, accts["entity"], period="month", end_date="2026-10-31", as_of=AS_OF
    )
    tax = review["selected"]["tax"]
    business = review["selected"]["business"]
    assert tax["revenue"]["cents"] == 100_000
    assert tax["cost_of_sale"]["agent_splits"]["cents"] == 40_000
    assert tax["cost_of_sale"]["referral_fees"]["cents"] == 8_000
    assert tax["cost_of_sale"]["broker_cost"]["cents"] == 6_000
    assert tax["cost_of_sale"]["total"]["cents"] == 54_000
    assert tax["gross_profit"]["cents"] == 46_000
    assert tax["operating_expenses"]["lead_gen"]["cents"] == 10_000
    assert tax["operating_expenses"]["people"]["cents"] == 20_000  # staff + owner pay
    assert tax["operating_expenses"]["overhead"]["cents"] == 9_000
    assert tax["operating_expenses"]["total"]["cents"] == 39_000
    assert tax["net_operating_profit"]["cents"] == 7_000
    assert tax["net_income"]["cents"] == 12_000  # plus flip income
    assert business["operating_expenses"]["people"]["cents"] == 8_000
    assert business["owner_pay"]["cents"] == 12_000
    assert business["operating_expenses"]["total"]["cents"] == 27_000
    assert business["net_operating_profit"]["cents"] == 19_000
    assert business["revenue"]["pct"] == 100.0
    assert tax["cost_of_sale"]["agent_splits"]["pct"] == 40.0
    recon = review["selected"]["reconciliation"]
    assert recon["ties"] is True
    assert recon["owner_pay_cents"] == 12_000
    labels = {row["label"] for row in review["selected"]["adjustments"]}
    assert "Mike & Molly owner pay removed from People" in labels
    assert "Investment / flip income" in labels
    ytd = review["ytd"]["business"]
    assert ytd["owner_pay"]["cents"] == 12_000


def test_data_readiness_expenses_only_when_uncategorized_over_20(session):
    accts = _books(session)
    _ready_month(session, accts, uncat_cents=40_000)
    review = build_pnl_review(
        session, accts["entity"], period="month", end_date="2026-10-31", as_of=AS_OF
    )
    ready = review["data_readiness"]
    assert ready["status"] == "expenses_only"
    assert ready["uncategorized_income_cents"] == 40_000
    assert ready["uncategorized_income_pct"] > 20
    assert "Expenses Only" in ready["label"]
    narrative = review["selected"]["narrative"]
    assert "Do not read gross margin" in narrative["text"]
    assert all(section["id"] != "cos" for section in narrative["sections"])


def test_data_readiness_expenses_only_when_cos_missing(session):
    accts = _books(session)
    _ready_month(session, accts, cos=False)
    review = build_pnl_review(
        session, accts["entity"], period="month", end_date="2026-10-31", as_of=AS_OF
    )
    assert review["data_readiness"]["status"] == "expenses_only"
    assert "Cost of sale is missing" in review["data_readiness"]["reason"]


def test_ready_when_commissions_are_categorized(session):
    accts = _books(session)
    _ready_month(session, accts)
    review = build_pnl_review(
        session, accts["entity"], period="month", end_date="2026-10-31", as_of=AS_OF
    )
    assert review["data_readiness"]["status"] == "ready"


def test_missing_closings_when_income_is_zero(session):
    accts = _books(session)
    review = build_pnl_review(
        session, accts["entity"], period="month", end_date="2026-10-31", as_of=AS_OF
    )
    ready = review["data_readiness"]
    assert ready["status"] == "missing_closings"
    assert "Missing closings" in ready["label"]
    assert "$0" in ready["label"]


def test_benchmark_thresholds():
    healthy = BucketSet(
        revenue=100_000,
        agent_splits=40_000,
        referral_fees=5_000,
        broker_cost=5_000,
        lead_gen=10_000,
        people=10_000,
        overhead=10_000,
    )
    marks = benchmarks_for(healthy, comparable=True)
    assert marks["agent_splits"]["status"] == "healthy"
    assert marks["referral_fees"]["status"] == "healthy"
    assert marks["broker_cost"]["status"] == "healthy"
    assert marks["operating_expenses"]["status"] == "healthy"
    assert marks["net_profit"]["status"] == "healthy"

    watch = BucketSet(
        revenue=100_000,
        agent_splits=51_000,
        referral_fees=16_000,
        broker_cost=9_000,
        lead_gen=4_000,
        people=4_000,
        overhead=4_000,
    )
    marks = benchmarks_for(watch, comparable=True)
    assert marks["agent_splits"]["status"] == "watch"
    assert marks["referral_fees"]["status"] == "red"
    assert marks["referral_fees"]["upside_cents"] == 6_000
    assert marks["broker_cost"]["status"] == "watch"
    assert marks["operating_expenses"]["status"] == "underspend"

    over = BucketSet(
        revenue=100_000,
        agent_splits=47_000,
        referral_fees=12_000,
        broker_cost=7_000,
        lead_gen=12_000,
        people=12_000,
        overhead=12_000,
    )
    marks = benchmarks_for(over, comparable=True)
    assert marks["agent_splits"]["status"] == "normal"
    assert marks["referral_fees"]["status"] == "goal"
    assert marks["referral_fees"]["upside_cents"] == 2_000
    assert marks["operating_expenses"]["status"] == "overspend"


def test_core_vs_soi_filter(session):
    accts = _books(session)
    entity = accts["entity"]
    bank = accts["bank"]
    _post(
        session,
        entity,
        on=date(2026, 10, 4),
        num="CORE-INC",
        lines=[
            leg(bank, debit=80_000, payee="Kenny Chung"),
            leg(accts["income"], credit=80_000, payee="Kenny Chung"),
        ],
    )
    _post(
        session,
        entity,
        on=date(2026, 10, 4),
        num="CORE-COS",
        lines=[
            leg(accts["splits"], debit=32_000, payee="Kenny Chung"),
            leg(bank, credit=32_000),
        ],
    )
    _post(
        session,
        entity,
        on=date(2026, 10, 5),
        num="SOI-INC",
        lines=[
            leg(bank, debit=20_000, payee="Kate Frihse"),
            leg(accts["soi_income"], credit=20_000, payee="Kate Frihse"),
        ],
    )
    _post(
        session,
        entity,
        on=date(2026, 10, 5),
        num="SOI-COS",
        lines=[
            leg(accts["soi_splits"], debit=10_000, payee="Kate Frihse"),
            leg(accts["broker"], debit=2_000, payee="Kate Frihse"),
            leg(bank, credit=12_000),
        ],
    )
    core = build_pnl_review(
        session,
        entity,
        period="month",
        end_date="2026-10-31",
        team_segment="core",
        as_of=AS_OF,
    )
    soi = build_pnl_review(
        session,
        entity,
        period="month",
        end_date="2026-10-31",
        team_segment="soi",
        as_of=AS_OF,
    )
    all_view = build_pnl_review(
        session, entity, period="month", end_date="2026-10-31", as_of=AS_OF
    )
    assert core["selected"]["tax"]["revenue"]["cents"] == 80_000
    assert core["selected"]["tax"]["cost_of_sale"]["agent_splits"]["cents"] == 32_000
    assert soi["selected"]["tax"]["revenue"]["cents"] == 20_000
    assert soi["selected"]["tax"]["cost_of_sale"]["agent_splits"]["cents"] == 10_000
    assert soi["selected"]["tax"]["cost_of_sale"]["broker_cost"]["cents"] == 2_000
    assert all_view["selected"]["tax"]["revenue"]["cents"] == 100_000
    assert core["selected"]["benchmarks"]["comparable"] is False


def test_narrative_is_deterministic(session):
    accts = _books(session)
    _ready_month(session, accts, referral_cents=16_000)
    first = build_pnl_review(
        session, accts["entity"], period="month", end_date="2026-10-31", as_of=AS_OF
    )
    second = build_pnl_review(
        session, accts["entity"], period="month", end_date="2026-10-31", as_of=AS_OF
    )
    assert first["selected"]["narrative"] == second["selected"]["narrative"]
    text = first["selected"]["narrative"]["text"]
    assert "Tax View" in text
    assert "Business View" in text
    assert "Referral fees" in text
    assert first["selected"]["narrative"]["action_items"]
    assert any("referral" in item.lower() for item in first["selected"]["narrative"]["action_items"])


def test_pnl_review_api_and_roster_api(session):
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
        roster = client.get("/api/roster")
        assert roster.status_code == 200
        names = {row["name"] for row in roster.json()["agents"]}
        assert "Mike Roland" in names
        assert "Tatiana Davies" in names
        assert "Jamie Zahorobsky" not in names
        assert "Fred Ocon" not in names
        assert "Tyler Malkou" not in names
        assert "Robby Mendoza" not in names
        created = client.post(
            "/api/roster",
            json={"name": "Test Agent", "segment": "core", "aliases": ["T. Agent"]},
        )
        assert created.status_code == 200
        agent_id = created.json()["id"]
        updated = client.post(
            f"/api/roster/{agent_id}",
            json={"name": "Test Agent", "segment": "soi", "aliases": ["T. Agent"], "active": True},
        )
        assert updated.status_code == 200
        assert updated.json()["segment"] == "soi"
        review = client.get(
            "/api/reports/pnl-review",
            params={"period": "month", "end_date": "2026-10-31", "as_of": AS_OF},
        )
        assert review.status_code == 200
        body = review.json()
        assert body["period"] == "month"
        assert "selected" in body and "ytd" in body
        bad = client.get("/api/reports/pnl-review", params={"period": "custom"})
        assert bad.status_code == 400
    finally:
        app.dependency_overrides.clear()


def test_quarter_and_ytd_windows(session):
    accts = _books(session)
    entity = accts["entity"]
    bank = accts["bank"]
    _post(
        session,
        entity,
        on=date(2026, 8, 12),
        num="AUG",
        lines=[
            leg(bank, debit=10_000, payee="Sylvia Landa"),
            leg(accts["income"], credit=10_000, payee="Sylvia Landa"),
        ],
    )
    _post(
        session,
        entity,
        on=date(2026, 8, 12),
        num="AUG-COS",
        lines=[
            leg(accts["splits"], debit=4_000, payee="Sylvia Landa"),
            leg(bank, credit=4_000),
        ],
    )
    _ready_month(session, accts)
    quarter = build_pnl_review(
        session, entity, period="quarter", end_date="2026-10-15", as_of=AS_OF
    )
    assert quarter["start_date"] == "2026-10-01"
    assert quarter["end_date"] == "2026-12-31"
    ytd = build_pnl_review(session, entity, period="ytd", as_of=AS_OF)
    assert ytd["start_date"] == "2026-01-01"
    assert ytd["selected"]["tax"]["revenue"]["cents"] == 110_000
    custom = build_pnl_review(
        session,
        entity,
        period="custom",
        start_date="2026-08-01",
        end_date="2026-08-31",
        as_of=AS_OF,
    )
    assert custom["selected"]["tax"]["revenue"]["cents"] == 10_000


def test_readiness_helper_and_narrative_skip_margins():
    tax = BucketSet(revenue=100_000, uncategorized_income=25_000, agent_splits=40_000)
    ready = data_readiness(tax)
    assert ready["status"] == "expenses_only"
    narrative = build_narrative(
        readiness=ready,
        tax=tax,
        business=tax,
        marks={},
        adjustments=[],
        segment_note=None,
    )
    assert narrative["sections"][0]["id"] == "readiness"
    assert "gross margin" in narrative["text"]
